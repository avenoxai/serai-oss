import type { HubDataset } from "../types.js";
import { cloneDataset } from "./internal.js";

export type HubDatasetSeed = {
  [Collection in keyof HubDataset]?: HubDataset[Collection] | undefined;
};

export type NormalizedHubDataset = {
  [Collection in keyof HubDataset]-?: Exclude<HubDataset[Collection], undefined>;
};

/**
 * A fully-empty {@link HubDataset} with every collection present as `[]`.
 *
 * This is the fail-closed runtime seed: when no demo seed is supplied,
 * `createRuntimeStore` initializes the store with this instead of demo records,
 * so a scope-resolution miss reads against *nothing* rather than silently
 * succeeding against `ws_demo`/`agent_codex` (dogfood-recon R3).
 *
 * The explicit field list is intentional: the `NormalizedHubDataset`
 * `satisfies` guard forces this factory to be updated whenever a collection is
 * added to the dataset, which is safer than deriving keys from the demo dataset
 * (that would couple the runtime back to demo data and silently drop new
 * collections).
 */
export function createEmptyDataset(): HubDataset {
  return {
    workspaces: [],
    members: [],
    ownerApiKeys: [],
    resourcePermissions: [],
    projects: [],
    actors: [],
    sessions: [],
    actorScopeIntentStates: [],
    runs: [],
    runEvents: [],
    triggerRegistrations: [],
    inboundEvents: [],
    mcpConnections: [],
    integrations: [],
    extensionCatalog: [],
    extensionInstalls: [],
    projectToolBindings: [],
    sessionExtensionActivations: [],
    contextSources: [],
    documents: [],
    documentRevisions: [],
    documentChunks: [],
    documentIndexJobs: [],
    tools: [],
    recipes: [],
    recipeVersions: [],
    recipeRunPlans: [],
    agentTemplates: [],
    agentTemplateVersions: [],
    agentTemplateInstalls: [],
    workflowSchedules: [],
    workflowTasks: [],
    delegationRecords: [],
    delegationMessages: [],
    compactionArtifacts: [],
    acpSessions: [],
    acpCapabilitySnapshots: [],
    approvals: [],
    toolTrustPresets: [],
    receipts: [],
    memories: [],
    memoryProviderConnections: [],
    memoryOffloadCandidates: [],
    goalProfiles: [],
    goalResourceLinks: [],
    datasets: [],
    datasetIngests: [],
    datasetRows: [],
    operations: [],
    operationDatasetLinks: [],
    operationCycles: [],
    facts: [],
    skills: [],
    skillUsage: [],
    skillOutcomeEvents: [],
    skillAttributionEvents: [],
    forgeActionEvents: [],
    worklogEntries: [],
    metricSnapshots: [],
    contextExposures: [],
    benchLatencySpans: [],
    skillSyncStates: [],
    skillTombstones: [],
    skillImprovements: [],
    skillForgeObservations: [],
    skillForgeClusters: [],
    skillForgeFeedback: [],
    coachSuppressions: [],
    scratchpadNotes: [],
    scratchpadNoteOccurrences: [],
    workspaceSetupSteps: [],
    healthScoreSnapshots: [],
    toolEnrichmentFeedback: [],
    soulProfiles: [],
    soulEvents: [],
    seatProfiles: [],
    seatProfileEvents: [],
    seatTemplates: [],
    agentRegistrations: [],
    agentEnrollments: [],
    joinInvitations: [],
    agentHeartbeats: [],
    ownerElevationGrants: [],
    harnessProfiles: [],
    hookEvents: [],
    policyBundles: [],
    policyRules: [],
    policyDecisionEvents: [],
    retrievalReceipts: [],
    retrievalUsage: [],
    keyRecords: [],
    encryptedPayloads: [],
    resourceVersions: [],
    checkpoints: [],
    handoffs: [],
    resourceCrews: [],
    resourceCrewMembers: [],
    resourceMarkings: [],
    resourceMarkingHorizons: [],
    resourceShareGrants: [],
    resourcePromotions: [],
    resourceContributors: [],
    workflowLiveItems: [],
    warRoomEvents: [],
    workspaceTuningOverrides: [],
    toolInvocationOutbox: []
  } satisfies NormalizedHubDataset;
}

function fillMissingCollection<Collection extends keyof HubDataset>(
  target: HubDatasetSeed,
  defaults: NormalizedHubDataset,
  collection: Collection
): void {
  if (target[collection] === undefined) {
    target[collection] = defaults[collection];
  }
}

const HUB_DATASET_COLLECTIONS = Object.keys(createEmptyDataset()) as ReadonlyArray<keyof HubDataset>;

/**
 * The first collection of a would-be dataset that is present but is not an array, if any.
 *
 * Absent is not malformed: an older writer never knew the collections added after it, and
 * {@link normalizeHubDatasetSeed} fills those. A collection that is there and holds `null`, a
 * string or an object is a different thing: nothing writes that shape, so the input is corrupt,
 * and an empty array in its place would report "no receipts" for a ledger nobody could read.
 */
export function malformedHubDatasetCollection(candidate: object): keyof HubDataset | undefined {
  const collections = candidate as Record<string, unknown>;
  return HUB_DATASET_COLLECTIONS.find((collection) =>
    collections[collection] !== undefined && !Array.isArray(collections[collection])
  );
}

function describeMalformedCollection(value: unknown): string {
  return value === null ? "null" : typeof value;
}

/**
 * Turns legacy partial dataset seeds into one complete, exhaustive store seed.
 *
 * This is the one place a dataset becomes complete: every store constructs its dataset through
 * it, so the readers downstream take `dataset.receipts`, `dataset.harnessProfiles` and the rest
 * as arrays without re-checking. It therefore refuses a seed whose collection is present but
 * not an array instead of passing it on to fail as an anonymous TypeError in whichever reader
 * touches it first.
 *
 * The default path deep-clones the supplied records before filling absent
 * collections, matching the stores' historical clone semantics without
 * mutating their caller. `clone: false` deliberately normalizes the caller's
 * object in place so existing array identities remain usable by mirror/runtime
 * callers that share a seed.
 */
export function normalizeHubDatasetSeed(
  seed?: HubDatasetSeed,
  options?: { clone?: boolean }
): NormalizedHubDataset {
  if (seed !== undefined) {
    // Before the clone: a JSON round trip would turn some malformed shapes into others.
    const malformed = malformedHubDatasetCollection(seed);
    if (malformed !== undefined) {
      throw new TypeError(
        `Hub dataset collection "${malformed}" must be an array, got ` +
        `${describeMalformedCollection((seed as Record<string, unknown>)[malformed])}.`
      );
    }
  }
  const defaults = createEmptyDataset() as NormalizedHubDataset;
  const target = options?.clone === false && seed !== undefined
    ? seed
    : seed === undefined
      ? {}
      : cloneDataset(seed as HubDataset);

  for (const collection of Object.keys(defaults) as Array<keyof HubDataset>) {
    fillMissingCollection(target, defaults, collection);
  }

  return target as NormalizedHubDataset;
}
