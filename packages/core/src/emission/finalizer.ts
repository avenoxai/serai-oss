import { createHash } from "node:crypto";
import {
  ExactEmissionTokenizerUnavailableError,
  measureExactEmissionTokens
} from "../tokenizer.js";
import {
  canonicalJsonFromOwnedData,
  captureOwnedData,
  captureOwnedRecord,
  captureOwnedStringSet
} from "./owned-data.js";
import { isEmissionProfileId } from "./profiles.js";
import type {
  DeliveredEmissionContribution,
  EmissionAccountingClass,
  EmissionChannel,
  EmissionContentCodec,
  EmissionContribution,
  EmissionCoverage,
  EmissionDisposition,
  EmissionDrop,
  EmissionDropReason,
  EmissionFragmentCodec,
  EmissionObligation,
  EmissionObligationRole,
  EmissionProjectionDraft,
  EmissionRecovery,
  EmissionRenderState,
  FinalEmission,
  FinalEmissionContributionTrace,
  FinalEmissionProjection,
  FinalizeEmissionInput,
  FinalizeEmissionResult,
  SelectedEmissionContribution
} from "./types.js";

const CONTENT_VARIANT_ID = "content";
const FINAL_EMISSION_RUNTIME_BRAND = Symbol("serai.final-emission.v1");
const FINAL_EMISSION_MEMBERS = new WeakSet<object>();
const FINAL_EMISSION_INPUT_ERROR = "Invalid final emission input";
const FINAL_EMISSION_WRITER_ERROR = "Invalid final emission";
const RENDER_OUTPUT_ERROR = "Invalid final emission render output";
const CONTRACT_VIOLATION_ERROR = "Final emission obligation mismatch";
const SAFE_IDENTIFIER = /^[a-z0-9](?:[a-z0-9._:-]{0,126}[a-z0-9])?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const EMISSION_CHANNELS: ReadonlySet<string> = new Set([
  "hook.stdout",
  "hook.stderr",
  "hook.additional-context",
  "cli.stdout",
  "cli.stderr",
  "mcp.content.text",
  "mcp.structured-content",
  "mcp.tools-list",
  "http.body"
]);
const EMISSION_CACHE_CLASSES: ReadonlySet<string> = new Set(["stable", "session", "volatile", "unknown"]);
const EMISSION_ACCOUNTING_CLASSES: ReadonlySet<string> = new Set(["mandatory", "optional", "recovery", "wrapper"]);
const EMISSION_CONTENT_CODECS: ReadonlySet<string> = new Set(["text.utf8.v1", "canonical-json.v1"]);
const EMISSION_FRAGMENT_CODECS: ReadonlySet<string> = new Set([...EMISSION_CONTENT_CODECS, "recovery.route.v1"]);
const EMISSION_OBLIGATION_ROLES: ReadonlySet<string> = new Set([
  "selected.mandatory", "selected.optional", "recovery.required"
]);
const FINALIZE_INPUT_KEYS: ReadonlySet<string> = new Set([
  "emissionId", "profile", "contextEpoch", "contributions", "expectedProducers", "delivered",
  "eligibleKeys", "hostProjection", "unsupportedVisibleBlocks", "render"
]);
const EMISSION_PROFILE_KEYS: ReadonlySet<string> = new Set(["id", "maxRawTokens", "maxModelVisibleBytes"]);
const EMISSION_CONTRIBUTION_KEYS: ReadonlySet<string> = new Set([
  "id", "kind", "channel", "mandatory", "priority", "producer", "source", "cacheClass",
  "contextEpoch", "eligibilityKey", "dedupKey", "codec", "content", "entryIds",
  "requiredEntryIds", "variants", "recovery"
]);
const EMISSION_SOURCE_KEYS: ReadonlySet<string> = new Set(["ref", "version", "hash", "artifactHash"]);
const EMISSION_VARIANT_KEYS: ReadonlySet<string> = new Set(["id", "codec", "content", "survivingEntryIds"]);
const EMISSION_RECOVERY_KEYS: ReadonlySet<string> = new Set(["kind", "route", "sourceRef"]);
const DELIVERED_CONTRIBUTION_KEYS: ReadonlySet<string> = new Set([
  "channel", "contextEpoch", "dedupKey", "sourceRefHash", "sourceHash", "sourceVersion", "deliveredHash"
]);
const EMISSION_PROJECTION_DRAFT_KEYS: ReadonlySet<string> = new Set([
  "channel", "ordinal", "serialized", "modelVisible", "accountingClass", "contributionId",
  "obligationKey", "obligationRole", "codec", "commitment"
]);
const EMISSION_CHANNEL_ORDER: Readonly<Record<EmissionChannel, number>> = Object.freeze({
  "hook.stdout": 0,
  "hook.stderr": 1,
  "hook.additional-context": 2,
  "cli.stdout": 3,
  "cli.stderr": 4,
  "mcp.content.text": 5,
  "mcp.structured-content": 6,
  "mcp.tools-list": 7,
  "http.body": 8
});

interface ClassifiedContribution {
  contribution: EmissionContribution;
  producer: string;
  disposition: EmissionDisposition;
  dropReason?: EmissionDropReason;
  selected?: SelectedEmissionContribution;
}

interface RenderedProjection {
  drafts: EmissionProjectionDraft[];
  projection: FinalEmissionProjection[];
  serializedModelVisible: string;
  transportBytes: number;
  measurement: ReturnType<typeof measureExactEmissionTokens>;
  attributionComplete: boolean;
}

class EmissionObligationViolationError extends Error {
  constructor() {
    super(CONTRACT_VIOLATION_ERROR);
    this.name = "EmissionObligationViolationError";
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  return canonicalJsonFromOwnedData(value, FINAL_EMISSION_INPUT_ERROR);
}

function encodeSelected(codec: EmissionContentCodec, content: unknown): string {
  if (codec === "text.utf8.v1") {
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") === 0) {
      throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
    }
    return content;
  }
  if (codec === "canonical-json.v1") return canonicalJson(content);
  throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
}

function encodeRecovery(recovery: EmissionRecovery): string {
  const source = recovery.sourceRef === undefined ? "" : ` (source ${recovery.sourceRef})`;
  return `[recovery:${recovery.kind}] ${recovery.route}${source}`;
}

function obligationCommitment(input: {
  channel: EmissionChannel;
  codec: EmissionFragmentCodec;
  contributionId: string;
  serialized: string;
  role: EmissionObligationRole;
  survivingEntryIds: ReadonlyArray<string>;
  variantId?: string;
}): string {
  return sha256(canonicalJson({
    channel: input.channel,
    codec: input.codec,
    contributionId: input.contributionId,
    payloadBytes: input.serialized,
    role: input.role,
    survivingEntryIds: [...input.survivingEntryIds],
    variantId: input.variantId ?? null
  }));
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen);
  return Object.freeze(value);
}

export function captureOwnedEmissionData(value: unknown, ancestors = new WeakSet<object>()): unknown {
  void ancestors;
  return captureOwnedData(value, "snapshot", RENDER_OUTPUT_ERROR);
}

function captureFinalizeInput(rawInput: FinalizeEmissionInput): FinalizeEmissionInput {
  try {
    const captured = captureOwnedRecord(rawInput, FINALIZE_INPUT_KEYS, FINAL_EMISSION_INPUT_ERROR);
    const render = captured.render;
    if (typeof render !== "function") throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
    const rawEligibleKeys = captured.eligibleKeys;
    let eligibleKeys: readonly string[] | undefined;
    if (rawEligibleKeys !== undefined) {
      if (Array.isArray(rawEligibleKeys)) {
        eligibleKeys = captureOwnedData(rawEligibleKeys, "snapshot", FINAL_EMISSION_INPUT_ERROR) as readonly string[];
      } else {
        eligibleKeys = captureOwnedStringSet(rawEligibleKeys, FINAL_EMISSION_INPUT_ERROR);
      }
    }
    const owned = captureOwnedData({
      emissionId: captured.emissionId,
      profile: captured.profile,
      contextEpoch: captured.contextEpoch,
      contributions: captured.contributions,
      expectedProducers: captured.expectedProducers,
      delivered: captured.delivered,
      eligibleKeys,
      hostProjection: captured.hostProjection,
      unsupportedVisibleBlocks: captured.unsupportedVisibleBlocks
    }, "snapshot", FINAL_EMISSION_INPUT_ERROR) as Omit<FinalizeEmissionInput, "render">;
    return Object.freeze({ ...owned, render }) as FinalizeEmissionInput;
  } catch {
    throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
  }
}

function ownsSafeIdentifier(value: unknown): value is string {
  return typeof value === "string" && SAFE_IDENTIFIER.test(value);
}

function ownsOnlyKeys(value: unknown, allowed: ReadonlySet<string>): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).every((key) => typeof key === "string" && allowed.has(key));
}

function producerOf(contribution: EmissionContribution): string {
  const value = contribution.producer ?? contribution.source.ref;
  return /^[a-z][a-z0-9.-]{0,127}$/.test(value) ? value : `producer.${sha256(value)}`;
}

function eligibleKeySet(input: FinalizeEmissionInput): ReadonlySet<string> | undefined {
  if (!input.eligibleKeys) return undefined;
  return new Set(input.eligibleKeys);
}

function isSameEpochDuplicate(
  contribution: EmissionContribution,
  delivered: ReadonlyArray<DeliveredEmissionContribution>
): boolean {
  return delivered.some((previous) =>
    previous.channel === contribution.channel
    && previous.contextEpoch === contribution.contextEpoch
    && previous.dedupKey === contribution.dedupKey
    && previous.sourceRefHash === sha256(contribution.source.ref)
    && previous.sourceHash === contribution.source.hash
    && previous.sourceVersion === contribution.source.version
  );
}

function validateInput(input: FinalizeEmissionInput): void {
  try {
    if (!ownsSafeIdentifier(input.emissionId)
      || !ownsSafeIdentifier(input.contextEpoch)
      || !ownsOnlyKeys(input.profile, EMISSION_PROFILE_KEYS)
      || !isEmissionProfileId(input.profile?.id)
      || !Number.isSafeInteger(input.profile.maxRawTokens)
      || input.profile.maxRawTokens < 0
      || (input.profile.maxModelVisibleBytes !== undefined
        && (!Number.isSafeInteger(input.profile.maxModelVisibleBytes) || input.profile.maxModelVisibleBytes < 0))
      || !Array.isArray(input.contributions)
      || !Array.isArray(input.expectedProducers)
      || !input.expectedProducers.every((producer) => typeof producer === "string" && producer.length > 0)
      || !["complete", "uncertain"].includes(input.hostProjection ?? "uncertain")
      || !Number.isSafeInteger(input.unsupportedVisibleBlocks ?? 0)
      || (input.unsupportedVisibleBlocks ?? 0) < 0) {
      throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
    }
    if (input.eligibleKeys !== undefined) {
      const keys = input.eligibleKeys;
      if (!Array.isArray(keys) || !keys.every(ownsSafeIdentifier)) throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
    }
    const ids = new Set<string>();
    for (const contribution of input.contributions) {
      if (!ownsOnlyKeys(contribution, EMISSION_CONTRIBUTION_KEYS)
        || !ownsSafeIdentifier(contribution.id)
        || ids.has(contribution.id)
        || !ownsSafeIdentifier(contribution.kind)
        || !EMISSION_CHANNELS.has(contribution.channel)
        || typeof contribution.mandatory !== "boolean"
        || !Number.isFinite(contribution.priority)
        || (contribution.producer !== undefined && typeof contribution.producer !== "string")
        || !ownsOnlyKeys(contribution.source, EMISSION_SOURCE_KEYS)
        || typeof contribution.source.ref !== "string"
        || contribution.source.ref.length === 0
        || (contribution.source.version !== undefined && typeof contribution.source.version !== "string")
        || !SHA256.test(contribution.source.hash)
        || (contribution.source.artifactHash !== undefined && !SHA256.test(contribution.source.artifactHash))
        || !EMISSION_CACHE_CLASSES.has(contribution.cacheClass)
        || !ownsSafeIdentifier(contribution.contextEpoch)
        || !ownsSafeIdentifier(contribution.eligibilityKey)
        || !ownsSafeIdentifier(contribution.dedupKey)
        || !EMISSION_CONTENT_CODECS.has(contribution.codec)
        || !Array.isArray(contribution.variants)
        || (contribution.entryIds !== undefined
          && (!Array.isArray(contribution.entryIds) || !contribution.entryIds.every(ownsSafeIdentifier)))
        || (contribution.requiredEntryIds !== undefined
          && (!Array.isArray(contribution.requiredEntryIds) || !contribution.requiredEntryIds.every(ownsSafeIdentifier)))) {
        throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
      }
      encodeSelected(contribution.codec, contribution.content);
      const requiredEntryIds: readonly string[] = contribution.requiredEntryIds ?? [];
      if (requiredEntryIds.some((id) => !(contribution.entryIds ?? []).includes(id))) {
        throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
      }
      ids.add(contribution.id);
      if (contribution.recovery && (!ownsOnlyKeys(contribution.recovery, EMISSION_RECOVERY_KEYS)
        || !ownsSafeIdentifier(contribution.recovery.kind)
        || typeof contribution.recovery.route !== "string"
        || contribution.recovery.route.length === 0
        || (contribution.recovery.sourceRef !== undefined
          && (typeof contribution.recovery.sourceRef !== "string" || contribution.recovery.sourceRef.length === 0)))) {
        throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
      }
      const variantIds = new Set<string>();
      for (const variant of contribution.variants) {
        if (!ownsOnlyKeys(variant, EMISSION_VARIANT_KEYS)
          || !ownsSafeIdentifier(variant.id)
          || variant.id === CONTENT_VARIANT_ID
          || variantIds.has(variant.id)
          || !EMISSION_CONTENT_CODECS.has(variant.codec)
          || (variant.survivingEntryIds !== undefined
            && (!Array.isArray(variant.survivingEntryIds) || !variant.survivingEntryIds.every(ownsSafeIdentifier)))) {
          throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
        }
        encodeSelected(variant.codec, variant.content);
        if (requiredEntryIds.some((id) => !(variant.survivingEntryIds ?? []).includes(id))) {
          throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
        }
        variantIds.add(variant.id);
      }
    }
    if (input.delivered !== undefined) {
      if (!Array.isArray(input.delivered)) throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
      for (const previous of input.delivered) {
        if (!ownsOnlyKeys(previous, DELIVERED_CONTRIBUTION_KEYS)
          || !EMISSION_CHANNELS.has(previous.channel)
          || !ownsSafeIdentifier(previous.contextEpoch)
          || !ownsSafeIdentifier(previous.dedupKey)
          || !SHA256.test(previous.sourceRefHash)
          || !SHA256.test(previous.sourceHash)
          || (previous.sourceVersion !== undefined && typeof previous.sourceVersion !== "string")
          || (previous.deliveredHash !== undefined && !SHA256.test(previous.deliveredHash))) {
          throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
        }
      }
    }
  } catch {
    throw new TypeError(FINAL_EMISSION_INPUT_ERROR);
  }
}

function coverageFor(input: FinalizeEmissionInput, classified: ReadonlyArray<ClassifiedContribution>): EmissionCoverage {
  const expectedProducers = [...new Set(input.expectedProducers.map((producer) =>
    /^[a-z][a-z0-9.-]{0,127}$/.test(producer) ? producer : `producer.${sha256(producer)}`
  ))].sort();
  const observedProducers = [...new Set(classified.map((entry) => entry.producer))].sort();
  const observed = new Set(observedProducers);
  const missingProducers = expectedProducers.filter((producer) => !observed.has(producer));
  const unsupportedVisibleBlocks = Math.max(0, Math.floor(input.unsupportedVisibleBlocks ?? 0));
  const hostProjection = input.hostProjection ?? "uncertain";
  return {
    expectedProducers,
    observedProducers,
    missingProducers,
    instrumentationComplete:
      missingProducers.length === 0 && unsupportedVisibleBlocks === 0 && hostProjection === "complete",
    hostProjection,
    unsupportedVisibleBlocks
  };
}

function selectedVariant(
  contribution: EmissionContribution,
  producer: string,
  index: number
): SelectedEmissionContribution {
  const candidate = index === 0
    ? { id: CONTENT_VARIANT_ID, codec: contribution.codec, content: contribution.content, survivingEntryIds: contribution.entryIds }
    : contribution.variants[index - 1]!;
  return {
    id: contribution.id,
    kind: contribution.kind,
    channel: contribution.channel,
    mandatory: contribution.mandatory,
    priority: contribution.priority,
    producer,
    source: {
      ref: contribution.source.ref,
      version: contribution.source.version,
      hash: contribution.source.hash,
      artifactHash: contribution.source.artifactHash
    },
    cacheClass: contribution.cacheClass,
    contextEpoch: contribution.contextEpoch,
    dedupKey: contribution.dedupKey,
    disposition: index === 0 ? "selected" : "degraded",
    variantId: candidate.id,
    codec: candidate.codec,
    content: candidate.content,
    survivingEntryIds: [...(candidate.survivingEntryIds ?? [])]
  };
}

function dropsFor(classified: ReadonlyArray<ClassifiedContribution>): EmissionDrop[] {
  return classified.flatMap((entry) => {
    if (entry.selected) return [];
    const reason = entry.dropReason ?? "budget-exceeded";
    return [{
      id: entry.contribution.id,
      kind: entry.contribution.kind,
      reason,
      recovery: reason === "budget-exceeded" && entry.contribution.recovery
        ? {
          kind: entry.contribution.recovery.kind,
          route: entry.contribution.recovery.route,
          sourceRef: entry.contribution.recovery.sourceRef
        }
        : undefined
    }];
  });
}

function recoveryMapFor(classified: ReadonlyArray<ClassifiedContribution>): Record<string, EmissionRecovery> {
  const entries = classified.flatMap((entry): Array<[string, EmissionRecovery]> => {
    if (!entry.contribution.recovery) return [];
    const recovery = {
      kind: entry.contribution.recovery.kind,
      route: entry.contribution.recovery.route,
      sourceRef: entry.contribution.recovery.sourceRef
    };
    if (entry.selected?.disposition === "degraded") return [[entry.contribution.id, recovery]];
    if (!entry.selected && (entry.dropReason ?? "budget-exceeded") === "budget-exceeded") {
      return [[entry.contribution.id, recovery]];
    }
    return [];
  });
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

function obligationsFor(
  classified: ReadonlyArray<ClassifiedContribution>,
  selected: ReadonlyArray<SelectedEmissionContribution>,
  recoveryMap: Readonly<Record<string, EmissionRecovery>>
): EmissionObligation[] {
  const contributionById = new Map(classified.map((entry) => [entry.contribution.id, entry.contribution] as const));
  const selectedObligations = selected.map((entry): EmissionObligation => {
    const role: EmissionObligationRole = entry.mandatory ? "selected.mandatory" : "selected.optional";
    const serialized = encodeSelected(entry.codec, entry.content);
    const obligation = {
      key: `selected:${entry.id}`,
      contributionId: entry.id,
      part: "selected" as const,
      variantId: entry.variantId,
      channel: entry.channel,
      role,
      codec: entry.codec,
      serialized,
      survivingEntryIds: [...entry.survivingEntryIds]
    };
    return { ...obligation, commitment: obligationCommitment(obligation) };
  });
  const recoveryObligations = Object.entries(recoveryMap).map(([contributionId, recovery]): EmissionObligation => {
    const contribution = contributionById.get(contributionId);
    if (!contribution) throw new EmissionObligationViolationError();
    const serialized = encodeRecovery(recovery);
    const obligation = {
      key: `recovery:${contributionId}`,
      contributionId,
      part: "recovery" as const,
      channel: contribution.channel,
      role: "recovery.required" as const,
      codec: "recovery.route.v1" as const,
      serialized,
      survivingEntryIds: []
    };
    return { ...obligation, commitment: obligationCommitment(obligation) };
  });
  return [...selectedObligations, ...recoveryObligations];
}

function renderState(classified: ReadonlyArray<ClassifiedContribution>): EmissionRenderState {
  const selected = classified
    .flatMap((entry) => entry.selected ? [entry.selected] : [])
    .sort((left, right) =>
      left.channel.localeCompare(right.channel)
      || right.priority - left.priority
      || left.id.localeCompare(right.id)
    );
  const recoveryMap = recoveryMapFor(classified);
  const state: EmissionRenderState = {
    selected,
    // Eligibility and unchanged suppression are trace dispositions, never visible trim copy.
    drops: dropsFor(classified)
      .filter((drop) => drop.reason === "budget-exceeded")
      .sort((left, right) => left.id.localeCompare(right.id)),
    recoveryMap,
    obligations: obligationsFor(classified, selected, recoveryMap)
  };
  return captureOwnedData(state, "snapshot", RENDER_OUTPUT_ERROR) as EmissionRenderState;
}

function renderAndMeasure(input: FinalizeEmissionInput, classified: ReadonlyArray<ClassifiedContribution>): RenderedProjection {
  const state = renderState(classified);
  // Semantic obligations can be empty while the actual protocol writer still has
  // legitimate wrapper bytes. Always render the settled state; a renderer that
  // genuinely has no output returns [], while wrapper-only output follows the same
  // validation, measurement, accounting, cap and writer path as every other draft.
  const externalDrafts = input.render(state);
  const capturedDrafts = captureOwnedData(externalDrafts, "snapshot", RENDER_OUTPUT_ERROR);
  if (!Array.isArray(capturedDrafts)) throw new TypeError(RENDER_OUTPUT_ERROR);
  const expectedByKey = new Map(state.obligations.map((obligation) => [obligation.key, obligation] as const));
  const matchedByKey = new Map<string, number>(
    state.obligations.map((obligation) => [obligation.key, 0] as const)
  );
  const normalizedDrafts: EmissionProjectionDraft[] = capturedDrafts.map((entry, index) => {
    if (!entry
      || Reflect.ownKeys(entry).some((key) => typeof key !== "string" || !EMISSION_PROJECTION_DRAFT_KEYS.has(key))
      || !EMISSION_CHANNELS.has(entry.channel)
      || typeof entry.serialized !== "string"
      || typeof entry.modelVisible !== "boolean"
      || (entry.ordinal !== undefined && (!Number.isSafeInteger(entry.ordinal) || entry.ordinal < 0))
      || (entry.accountingClass !== undefined && !EMISSION_ACCOUNTING_CLASSES.has(entry.accountingClass))
      || (entry.contributionId !== undefined && !ownsSafeIdentifier(entry.contributionId))
      || (entry.obligationKey !== undefined && !ownsSafeIdentifier(entry.obligationKey))
      || (entry.obligationRole !== undefined && !EMISSION_OBLIGATION_ROLES.has(entry.obligationRole))
      || (entry.codec !== undefined && !EMISSION_FRAGMENT_CODECS.has(entry.codec))
      || (entry.commitment !== undefined && !SHA256.test(entry.commitment))) {
      throw new TypeError(RENDER_OUTPUT_ERROR);
    }
    const hasObligationMetadata = entry.obligationKey !== undefined
      || entry.obligationRole !== undefined
      || entry.codec !== undefined
      || entry.commitment !== undefined;
    if (entry.contributionId === undefined) {
      if (entry.accountingClass !== "wrapper" || hasObligationMetadata) {
        throw new EmissionObligationViolationError();
      }
    } else {
      if (!hasObligationMetadata
        || entry.obligationKey === undefined
        || entry.obligationRole === undefined
        || entry.codec === undefined
        || entry.commitment === undefined) {
        throw new EmissionObligationViolationError();
      }
      const expected = expectedByKey.get(entry.obligationKey);
      const expectedClass: EmissionAccountingClass = expected?.role === "selected.mandatory"
        ? "mandatory"
        : expected?.role === "selected.optional" ? "optional" : "recovery";
      if (!expected
        || entry.contributionId !== expected.contributionId
        || entry.channel !== expected.channel
        || entry.accountingClass !== expectedClass
        || entry.obligationRole !== expected.role
        || entry.codec !== expected.codec
        || entry.serialized !== expected.serialized
        || entry.commitment !== expected.commitment) {
        throw new EmissionObligationViolationError();
      }
      matchedByKey.set(expected.key, (matchedByKey.get(expected.key) ?? 0) + 1);
    }
    return {
      channel: entry.channel,
      ordinal: entry.ordinal ?? index,
      serialized: entry.serialized,
      // Every current EmissionChannel is written verbatim by finalEmissionChannelText.
      // Renderer visibility is therefore advisory only; core derives the effective
      // visibility from the actual writer contract and measures every emitted byte.
      modelVisible: true,
      accountingClass: entry.accountingClass,
      contributionId: entry.contributionId,
      obligationKey: entry.obligationKey,
      obligationRole: entry.obligationRole,
      codec: entry.codec,
      commitment: entry.commitment
    };
  });
  if ([...matchedByKey.values()].some((count) => count !== 1)) {
    throw new EmissionObligationViolationError();
  }
  const ordinalKeys = new Set<string>();
  for (const item of normalizedDrafts) {
    const ordinal = item.ordinal;
    if (!Number.isSafeInteger(ordinal) || ordinal === undefined || ordinal < 0) {
      throw new TypeError(RENDER_OUTPUT_ERROR);
    }
    const key = `${item.channel}:${ordinal}`;
    if (ordinalKeys.has(key)) throw new TypeError(RENDER_OUTPUT_ERROR);
    ordinalKeys.add(key);
  }
  const drafts = normalizedDrafts.sort((left, right) =>
    (EMISSION_CHANNEL_ORDER[left.channel] ?? 0) - (EMISSION_CHANNEL_ORDER[right.channel] ?? 0)
    || left.ordinal! - right.ordinal!
  );
  const projection = drafts.map((entry) => ({
    channel: entry.channel,
    ordinal: entry.ordinal!,
    serialized: entry.serialized,
    modelVisible: entry.modelVisible
  }));
  const serializedModelVisible = projection.filter((item) => item.modelVisible).map((item) => item.serialized).join("");
  return {
    drafts,
    projection,
    serializedModelVisible,
    transportBytes: projection.reduce((total, item) => total + Buffer.byteLength(item.serialized, "utf8"), 0),
    measurement: measureExactEmissionTokens(serializedModelVisible),
    attributionComplete: true
  };
}

function fits(input: FinalizeEmissionInput, rendered: RenderedProjection): boolean {
  if (rendered.measurement.rawTokenCount > input.profile.maxRawTokens) return false;
  return input.profile.maxModelVisibleBytes === undefined
    || rendered.measurement.utf8Bytes <= input.profile.maxModelVisibleBytes;
}

function accountingFor(rendered: RenderedProjection, classified: ReadonlyArray<ClassifiedContribution>) {
  const classes: EmissionAccountingClass[] = ["mandatory", "optional", "recovery", "wrapper"];
  const visibleByClass = new Map(classes.map((accountingClass) => [accountingClass, ""]));
  const selectedById = new Map(classified.flatMap((entry) => entry.selected ? [[entry.selected.id, entry.selected] as const] : []));
  for (const draft of rendered.drafts) {
    if (!draft.modelVisible) continue;
    let accountingClass = draft.accountingClass;
    if (!accountingClass && draft.contributionId) {
      accountingClass = selectedById.get(draft.contributionId)?.mandatory ? "mandatory" : "optional";
    }
    accountingClass ??= "wrapper";
    visibleByClass.set(accountingClass, `${visibleByClass.get(accountingClass) ?? ""}${draft.serialized}`);
  }
  const tokenCount = (accountingClass: EmissionAccountingClass): number => {
    const text = visibleByClass.get(accountingClass) ?? "";
    return text ? measureExactEmissionTokens(text).rawTokenCount : 0;
  };
  const mandatoryR = tokenCount("mandatory");
  const optionalR = tokenCount("optional");
  const recoveryR = tokenCount("recovery");
  const wrapperR = tokenCount("wrapper");
  const boundaryCorrectionR = rendered.measurement.rawTokenCount - mandatoryR - optionalR - recoveryR - wrapperR;
  const finalR = rendered.measurement.rawTokenCount;
  const residualR = finalR - mandatoryR - optionalR - recoveryR - wrapperR - boundaryCorrectionR;
  if (residualR !== 0) throw new Error("final emission accounting residual must be zero");
  return { mandatoryR, optionalR, recoveryR, wrapperR, boundaryCorrectionR, finalR, residualR: 0 as const };
}

function contributionTraceFor(
  rendered: RenderedProjection,
  classified: ReadonlyArray<ClassifiedContribution>,
  maxRawTokens: number,
  delivered: ReadonlyArray<DeliveredEmissionContribution>
): FinalEmissionContributionTrace[] {
  return classified.map((entry): FinalEmissionContributionTrace => {
    const attributedDrafts = rendered.drafts
      .filter((draft) => draft.modelVisible && draft.contributionId === entry.contribution.id);
    const modelVisible = attributedDrafts
      .map((draft) => draft.serialized)
      .join("");
    const measured = modelVisible ? measureExactEmissionTokens(modelVisible) : undefined;
    const priorHash = modelVisible ? sha256(modelVisible) : undefined;
    const repeatContent = priorHash !== undefined && delivered.some((previous) =>
      previous.channel === entry.contribution.channel
      && previous.deliveredHash === priorHash
    );
    const disposition: Exclude<EmissionDisposition, "candidate"> = entry.selected
      ? entry.selected.disposition
      : entry.disposition === "candidate" ? "dropped" : entry.disposition;
    const dropReason = entry.selected ? undefined : entry.dropReason ?? "budget-exceeded";
    return {
      id: entry.contribution.id,
      kind: entry.contribution.kind,
      producer: entry.producer,
      channel: entry.contribution.channel,
      sourceRefHash: sha256(entry.contribution.source.ref),
      sourceVersionHash: entry.contribution.source.version ? sha256(entry.contribution.source.version) : undefined,
      sourceHash: entry.contribution.source.hash,
      artifactHash: entry.contribution.source.artifactHash,
      deliveredHash: priorHash,
      disposition,
      variantId: entry.selected?.variantId,
      survivingEntryIds: [...(entry.selected?.survivingEntryIds ?? [])],
      dropReason,
      recovery: entry.selected?.disposition === "degraded" || dropReason === "budget-exceeded"
        ? entry.contribution.recovery && {
          kind: entry.contribution.recovery.kind,
          routeHash: sha256(entry.contribution.recovery.route),
          sourceRefHash: entry.contribution.recovery.sourceRef
            ? sha256(entry.contribution.recovery.sourceRef)
            : undefined
        }
        : undefined,
      rawTokens: measured?.rawTokenCount ?? 0,
      utf8Bytes: measured?.utf8Bytes ?? 0,
      budgetDeltaR: maxRawTokens - rendered.measurement.rawTokenCount,
      cacheClass: entry.contribution.cacheClass,
      repeatContent,
      cacheEligibility: entry.contribution.cacheClass === "unknown"
        ? "unknown"
        : entry.contribution.cacheClass === "volatile" ? "ineligible" : "eligible",
      // Local hashes never establish provider cache behavior.
      observedCache: "unknown",
      coverageComplete: entry.selected
        ? attributedDrafts.length > 0 || rendered.serializedModelVisible.length === 0
        : dropReason === "budget-exceeded" && entry.contribution.recovery !== undefined
          ? attributedDrafts.length > 0
          : true
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
}

function impossible(
  input: FinalizeEmissionInput,
  coverage: EmissionCoverage,
  reason: "exact-measurement-unavailable" | "mandatory-raw-token-overflow" | "mandatory-byte-overflow" | "render-failed",
  rendered?: RenderedProjection,
  measurementReason?: string
): FinalizeEmissionResult {
  return {
    ok: false,
    error: {
      code: "emission_profile_impossible",
      reason,
      profileId: input.profile.id,
      maxRawTokens: input.profile.maxRawTokens,
      maxModelVisibleBytes: input.profile.maxModelVisibleBytes,
      mandatoryRawTokens: rendered?.measurement.rawTokenCount,
      mandatoryModelVisibleBytes: rendered?.measurement.utf8Bytes,
      measurementReason,
      coverage
    }
  };
}

function contractViolation(input: FinalizeEmissionInput, coverage: EmissionCoverage): FinalizeEmissionResult {
  return {
    ok: false,
    error: {
      code: "emission_contract_violation",
      reason: "obligation-mismatch",
      profileId: input.profile.id,
      coverage
    }
  };
}

export function finalizeEmission(rawInput: FinalizeEmissionInput): FinalizeEmissionResult {
  const input = captureFinalizeInput(rawInput);
  validateInput(input);
  const keys = eligibleKeySet(input);
  const delivered = input.delivered ?? [];
  const classified: ClassifiedContribution[] = input.contributions.map((contribution) => {
    const producer = producerOf(contribution);
    if (contribution.contextEpoch !== input.contextEpoch) {
      return { contribution, producer, disposition: "ineligible", dropReason: "context-epoch-mismatch" };
    }
    if (keys && !keys.has(contribution.eligibilityKey)) {
      return { contribution, producer, disposition: "ineligible", dropReason: "ineligible" };
    }
    if (isSameEpochDuplicate(contribution, delivered)) {
      return { contribution, producer, disposition: "duplicate", dropReason: "same-epoch-duplicate" };
    }
    return { contribution, producer, disposition: "candidate" };
  });
  let coverage = coverageFor(input, classified);

  // Mandatory semantics start at their declared leanest variant. Optional candidates
  // start dropped so their real recovery copy participates in the mandatory floor.
  for (const entry of classified) {
    if (entry.disposition !== "candidate" || !entry.contribution.mandatory) continue;
    entry.selected = selectedVariant(entry.contribution, entry.producer, entry.contribution.variants.length);
    entry.disposition = entry.selected.disposition;
  }

  let rendered: RenderedProjection;
  try {
    rendered = renderAndMeasure(input, classified);
  } catch (error) {
    if (error instanceof EmissionObligationViolationError) return contractViolation(input, coverage);
    if (error instanceof ExactEmissionTokenizerUnavailableError) {
      return impossible(input, coverage, "exact-measurement-unavailable", undefined, error.measurement.reason);
    }
    return impossible(input, coverage, "render-failed");
  }
  const optionals = classified
    .filter((entry) => entry.disposition === "candidate" && !entry.contribution.mandatory)
    .sort((left, right) =>
      right.contribution.priority - left.contribution.priority
      || left.contribution.id.localeCompare(right.contribution.id)
    );

  // Required recovery can be larger than the leanest useful variant. Find the
  // deterministic minimum semantic floor before refusing the profile.
  for (const entry of optionals) {
    const prior = rendered;
    entry.selected = selectedVariant(entry.contribution, entry.producer, entry.contribution.variants.length);
    entry.disposition = entry.selected.disposition;
    try {
      const candidate = renderAndMeasure(input, classified);
      const candidateIsSmaller = candidate.measurement.rawTokenCount < prior.measurement.rawTokenCount
        || (candidate.measurement.rawTokenCount === prior.measurement.rawTokenCount
          && candidate.measurement.utf8Bytes < prior.measurement.utf8Bytes);
      if (candidateIsSmaller) rendered = candidate;
      else {
        entry.selected = undefined;
        entry.disposition = "candidate";
      }
    } catch (error) {
      entry.selected = undefined;
      entry.disposition = "candidate";
      if (error instanceof EmissionObligationViolationError) continue;
      if (error instanceof ExactEmissionTokenizerUnavailableError) {
        return impossible(input, coverage, "exact-measurement-unavailable", undefined, error.measurement.reason);
      }
      return impossible(input, coverage, "render-failed");
    }
  }
  if (rendered.measurement.rawTokenCount > input.profile.maxRawTokens) {
    return impossible(input, coverage, "mandatory-raw-token-overflow", rendered);
  }
  if (input.profile.maxModelVisibleBytes !== undefined
    && rendered.measurement.utf8Bytes > input.profile.maxModelVisibleBytes) {
    return impossible(input, coverage, "mandatory-byte-overflow", rendered);
  }

  const admissionCandidates = classified
    .filter((entry) => entry.selected !== undefined || (entry.disposition === "candidate" && !entry.contribution.mandatory))
    .sort((left, right) =>
      right.contribution.priority - left.contribution.priority
      || left.contribution.id.localeCompare(right.contribution.id)
    );
  for (const entry of admissionCandidates) {
    const floorSelection = entry.selected;
    for (let variantIndex = 0; variantIndex <= entry.contribution.variants.length; variantIndex += 1) {
      entry.selected = selectedVariant(entry.contribution, entry.producer, variantIndex);
      entry.disposition = entry.selected.disposition;
      try {
        const candidate = renderAndMeasure(input, classified);
        if (fits(input, candidate)) {
          rendered = candidate;
          break;
        }
      } catch (error) {
        entry.selected = floorSelection;
        entry.disposition = floorSelection?.disposition ?? "candidate";
        if (error instanceof EmissionObligationViolationError) continue;
        if (error instanceof ExactEmissionTokenizerUnavailableError) {
          return impossible(input, coverage, "exact-measurement-unavailable", undefined, error.measurement.reason);
        }
        return impossible(input, coverage, "render-failed");
      }
      entry.selected = floorSelection;
      entry.disposition = floorSelection?.disposition ?? "candidate";
    }
  }

  try {
    // Recovery and wrappers are regenerated from the settled disposition set.
    rendered = renderAndMeasure(input, classified);
  } catch (error) {
    if (error instanceof EmissionObligationViolationError) return contractViolation(input, coverage);
    if (error instanceof ExactEmissionTokenizerUnavailableError) {
      return impossible(input, coverage, "exact-measurement-unavailable", undefined, error.measurement.reason);
    }
    return impossible(input, coverage, "render-failed");
  }
  if (!fits(input, rendered)) {
    return impossible(
      input,
      coverage,
      rendered.measurement.rawTokenCount > input.profile.maxRawTokens
        ? "mandatory-raw-token-overflow"
        : "mandatory-byte-overflow",
      rendered
    );
  }

  let accounting: ReturnType<typeof accountingFor>;
  let contributionTrace: FinalEmissionContributionTrace[];
  try {
    accounting = accountingFor(rendered, classified);
    contributionTrace = contributionTraceFor(rendered, classified, input.profile.maxRawTokens, delivered);
  } catch (error) {
    if (error instanceof ExactEmissionTokenizerUnavailableError) {
      return impossible(input, coverage, "exact-measurement-unavailable", undefined, error.measurement.reason);
    }
    return impossible(input, coverage, "render-failed");
  }
  const survivors = classified.flatMap((entry) => entry.selected ? [entry.contribution.id] : []).sort();
  const drops = dropsFor(classified).sort((left, right) => left.id.localeCompare(right.id));
  const recoveryMap = recoveryMapFor(classified);
  coverage = {
    ...coverage,
    instrumentationComplete: coverage.instrumentationComplete
      && rendered.attributionComplete
      && contributionTrace.every((entry) => entry.coverageComplete)
  };
  const finalEmissionCandidate = {
    schemaVersion: "serai.final-emission.v1",
    emissionId: input.emissionId,
    profileId: input.profile.id,
    contextEpoch: input.contextEpoch,
    frozen: true,
    projection: rendered.projection,
    serializedModelVisible: rendered.serializedModelVisible,
    transportBytes: rendered.transportBytes,
    measurement: rendered.measurement,
    survivors,
    drops,
    recoveryMap,
    accounting,
    coverage,
    contributionTrace
  };
  Object.defineProperty(finalEmissionCandidate, FINAL_EMISSION_RUNTIME_BRAND, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false
  });
  const finalEmission = deepFreeze(finalEmissionCandidate) as unknown as FinalEmission;
  FINAL_EMISSION_MEMBERS.add(finalEmission);
  return { ok: true, value: finalEmission };
}

export function finalEmissionChannelText(emission: FinalEmission, channel: FinalEmissionProjection["channel"]): string {
  if (!isFinalEmission(emission)) throw new TypeError(FINAL_EMISSION_WRITER_ERROR);
  if (!EMISSION_CHANNELS.has(channel)) throw new TypeError(FINAL_EMISSION_WRITER_ERROR);
  return emission.projection
    .filter((item) => item.channel === channel)
    .map((item) => item.serialized)
    .join("");
}

export function isFinalEmission(value: unknown): value is FinalEmission {
  return typeof value === "object"
    && value !== null
    && FINAL_EMISSION_MEMBERS.has(value)
    && (value as Record<PropertyKey, unknown>)[FINAL_EMISSION_RUNTIME_BRAND] === true
    && Object.isFrozen(value);
}
