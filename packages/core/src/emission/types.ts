import type { ExactEmissionTokenMeasurement } from "../tokenizer.js";

export type EmissionChannel =
  | "hook.stdout"
  | "hook.stderr"
  | "hook.additional-context"
  | "cli.stdout"
  | "cli.stderr"
  | "mcp.content.text"
  | "mcp.structured-content"
  | "mcp.tools-list"
  | "http.body";

export type EmissionDisposition =
  | "candidate"
  | "ineligible"
  | "duplicate"
  | "selected"
  | "degraded"
  | "dropped";

export type EmissionCacheClass = "stable" | "session" | "volatile" | "unknown";

export type EmissionContentCodec = "text.utf8.v1" | "canonical-json.v1";
export type EmissionFragmentCodec = EmissionContentCodec | "recovery.route.v1";
export type EmissionObligationRole = "selected.mandatory" | "selected.optional" | "recovery.required";

export type EmissionProfileId =
  | "filesystem-session-start-cold"
  | "filesystem-session-start-warm"
  | "changed-prompt"
  | "mcp-session-start"
  | "mcp-eager-manifest";

export interface EmissionContributionSource {
  ref: string;
  version?: string;
  hash: string;
  artifactHash?: string;
}

export interface EmissionRecovery {
  kind: string;
  route: string;
  sourceRef?: string;
}

export interface EmissionContributionVariant {
  /** Variants are declared richest to leanest. */
  id: string;
  codec: EmissionContentCodec;
  content: unknown;
  survivingEntryIds?: string[];
}

export interface EmissionContribution {
  id: string;
  kind: string;
  channel: EmissionChannel;
  mandatory: boolean;
  priority: number;
  /** Defaults to source.ref when omitted. */
  producer?: string;
  source: EmissionContributionSource;
  cacheClass: EmissionCacheClass;
  contextEpoch: string;
  eligibilityKey: string;
  dedupKey: string;
  /** Core owns the exact encoding for the richest `content` candidate. */
  codec: EmissionContentCodec;
  /** Ephemeral input. It is never copied to a final emission or trace payload. */
  content: unknown;
  entryIds?: string[];
  /** Every allowed variant must retain this requested include floor. */
  requiredEntryIds?: string[];
  /** Degraded alternatives, richest to leanest. `content` is always the richest candidate. */
  variants: EmissionContributionVariant[];
  recovery?: EmissionRecovery;
}

export interface DeliveredEmissionContribution {
  channel: EmissionChannel;
  contextEpoch: string;
  dedupKey: string;
  /** Privacy-safe identity of source.ref; required for same-source suppression. */
  sourceRefHash: string;
  sourceHash: string;
  sourceVersion?: string;
  /** Hash of previously model-visible bytes, when the host retained it. */
  deliveredHash?: string;
}

export interface SelectedEmissionContribution {
  id: string;
  kind: string;
  channel: EmissionChannel;
  mandatory: boolean;
  priority: number;
  producer: string;
  source: EmissionContributionSource;
  cacheClass: EmissionCacheClass;
  contextEpoch: string;
  dedupKey: string;
  disposition: "selected" | "degraded";
  variantId: string;
  codec: EmissionContentCodec;
  content: unknown;
  survivingEntryIds: string[];
}

export type EmissionDropReason =
  | "ineligible"
  | "context-epoch-mismatch"
  | "same-epoch-duplicate"
  | "budget-exceeded";

export interface EmissionDrop {
  id: string;
  kind: string;
  reason: EmissionDropReason;
  recovery?: EmissionRecovery;
}

export interface EmissionRenderState {
  readonly selected: ReadonlyArray<SelectedEmissionContribution>;
  readonly drops: ReadonlyArray<EmissionDrop>;
  readonly recoveryMap: Readonly<Record<string, EmissionRecovery>>;
  /** Core-authored exact semantic fragments for this one admission trial. */
  readonly obligations: ReadonlyArray<EmissionObligation>;
}

export interface EmissionObligation {
  key: string;
  contributionId: string;
  part: "selected" | "recovery";
  variantId?: string;
  channel: EmissionChannel;
  role: EmissionObligationRole;
  codec: EmissionFragmentCodec;
  serialized: string;
  commitment: string;
  survivingEntryIds: string[];
}

export type EmissionAccountingClass = "mandatory" | "optional" | "recovery" | "wrapper";

/** Adapter-private annotations are used for exact attribution and removed before freeze. */
export interface EmissionProjectionDraft {
  channel: EmissionChannel;
  ordinal?: number;
  serialized: string;
  /**
   * Legacy renderer declaration. Every current EmissionChannel is writer-visible,
   * so the finalizer derives effective visibility as true and never excludes bytes
   * from measurement or accounting based on this value.
   */
  modelVisible: boolean;
  accountingClass?: EmissionAccountingClass;
  contributionId?: string;
  /** Required together on every semantic fragment; absent on wrappers. */
  obligationKey?: string;
  obligationRole?: EmissionObligationRole;
  codec?: EmissionFragmentCodec;
  commitment?: string;
}

export interface FinalEmissionProjection {
  channel: EmissionChannel;
  ordinal: number;
  serialized: string;
  modelVisible: boolean;
}

export interface EmissionProfile {
  id: EmissionProfileId;
  maxRawTokens: number;
  maxModelVisibleBytes?: number;
}

export interface EmissionCoverage {
  expectedProducers: string[];
  observedProducers: string[];
  missingProducers: string[];
  instrumentationComplete: boolean;
  /** Host projection is explicitly unknown until an adapter pins its model-visible contract. */
  hostProjection: "complete" | "uncertain";
  unsupportedVisibleBlocks: number;
}

export interface FinalEmissionContributionTrace {
  id: string;
  kind: string;
  producer: string;
  channel: EmissionChannel;
  sourceRefHash: string;
  sourceVersionHash?: string;
  sourceHash: string;
  artifactHash?: string;
  deliveredHash?: string;
  disposition: Exclude<EmissionDisposition, "candidate">;
  variantId?: string;
  survivingEntryIds: string[];
  dropReason?: EmissionDropReason;
  recovery?: {
    kind: string;
    routeHash: string;
    sourceRefHash?: string;
  };
  rawTokens: number;
  utf8Bytes: number;
  budgetDeltaR: number;
  cacheClass: EmissionCacheClass;
  repeatContent: boolean;
  cacheEligibility: "eligible" | "ineligible" | "unknown";
  observedCache: "hit" | "miss" | "write" | "unknown";
  coverageComplete: boolean;
}

declare const FINAL_EMISSION_BRAND: unique symbol;

export interface FinalEmission {
  readonly [FINAL_EMISSION_BRAND]: true;
  schemaVersion: "serai.final-emission.v1";
  emissionId: string;
  profileId: string;
  contextEpoch: string;
  frozen: true;
  projection: ReadonlyArray<Readonly<FinalEmissionProjection>>;
  serializedModelVisible: string;
  transportBytes?: number;
  measurement: ExactEmissionTokenMeasurement;
  survivors: string[];
  drops: EmissionDrop[];
  recoveryMap: Record<string, EmissionRecovery>;
  accounting: {
    mandatoryR: number;
    optionalR: number;
    recoveryR: number;
    wrapperR: number;
    boundaryCorrectionR: number;
    finalR: number;
    residualR: 0;
  };
  coverage: EmissionCoverage;
  /** Privacy-safe attribution used to construct context.contribution traces. */
  contributionTrace: FinalEmissionContributionTrace[];
}

export interface FinalizeEmissionInput {
  emissionId: string;
  profile: EmissionProfile;
  contextEpoch: string;
  contributions: ReadonlyArray<EmissionContribution>;
  expectedProducers: ReadonlyArray<string>;
  delivered?: ReadonlyArray<DeliveredEmissionContribution>;
  eligibleKeys?: ReadonlySet<string> | ReadonlyArray<string>;
  hostProjection?: "complete" | "uncertain";
  unsupportedVisibleBlocks?: number;
  render(state: EmissionRenderState): ReadonlyArray<EmissionProjectionDraft>;
}

export type EmissionProfileImpossibleReason =
  | "exact-measurement-unavailable"
  | "mandatory-raw-token-overflow"
  | "mandatory-byte-overflow"
  | "render-failed";

export interface EmissionProfileImpossible {
  code: "emission_profile_impossible";
  reason: EmissionProfileImpossibleReason;
  profileId: EmissionProfileId;
  maxRawTokens: number;
  maxModelVisibleBytes?: number;
  mandatoryRawTokens?: number;
  mandatoryModelVisibleBytes?: number;
  measurementReason?: string;
  coverage: EmissionCoverage;
}

export interface EmissionContractViolation {
  code: "emission_contract_violation";
  reason: "obligation-mismatch";
  profileId: EmissionProfileId;
  coverage: EmissionCoverage;
}

export type FinalizeEmissionResult =
  | { ok: true; value: FinalEmission }
  | { ok: false; error: EmissionProfileImpossible | EmissionContractViolation };
