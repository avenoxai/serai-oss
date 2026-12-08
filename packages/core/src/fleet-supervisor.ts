import {
  CODEX_FLEET_REASONING_EFFORTS,
  fleetLaneClaimCoversPath,
  fleetLaneClaimStaticPrefix,
  fleetLaneRoleIsReadOnly,
  fleetLaneRoleReasoningEffort,
  normalizeFleetLaneRole
} from "./fleet-lanes.js";
import { parseLaneStyleContractSetting, type LaneStyleContractSetting } from "./style-contracts.js";
export const FLEET_LANE_OWNERSHIP_BUNDLES = {
  "fleet-conductor-contract": [
    "packages/core/src/fleet-conductor/types.ts",
    "packages/core/src/fleet-conductor/policy.ts",
    "packages/core/test/fleet-conductor.test.ts"
  ]
} as const satisfies Record<string, readonly string[]>;

export type FleetLaneOwnershipBundleName = keyof typeof FLEET_LANE_OWNERSHIP_BUNDLES;

export const FLEET_SUPERVISOR_PROFILES = ["laptop_safe", "workstation", "server", "manual"] as const;

export type FleetSupervisorProfile = typeof FLEET_SUPERVISOR_PROFILES[number];
export type FleetThermalPressure = "nominal" | "fair" | "serious" | "critical" | "unknown";

export interface FleetSupervisorLaneInput {
  instructions: string;
  assignedActorId?: string;
  assignedSurface?: string;
  providerAdapter?: string;
  model?: string;
  tier?: string;
  laneRole?: string;
  fleetCategory?: string;
  ownershipBundles?: string[];
  laneClaims: string[];
  /** Output-register contract for this lane: a contract id, "off", or "auto" (role default). */
  styleContract?: LaneStyleContractSetting;
  metadata?: Record<string, unknown>;
  context?: Record<string, unknown>;
}

export interface FleetSystemResources {
  cpuCount?: number;
  totalMemoryBytes?: number;
  freeMemoryBytes?: number;
  swapTotalBytes?: number;
  swapUsedBytes?: number;
  swapPressurePlatform?: "darwin" | "linux";
  nodeProcessCount?: number;
  mcpProcessCount?: number;
  possibleMcpHostProcessCount?: number;
  loadAverage1m?: number;
  batteryCharging?: boolean;
  batteryPercent?: number;
  thermalPressure?: FleetThermalPressure;
  observedCodexProcesses?: number;
  ignoredCodexProcesses?: number;
  staleCodexProcesses?: number;
  zombieCodexProcesses?: number;
  existingCodexProcesses?: number;
  existingFleetLaneProcesses?: number;
  observedFleetLaneProcesses?: number;
  ignoredFleetLaneProcesses?: number;
  staleFleetLaneProcesses?: number;
  zombieFleetLaneProcesses?: number;
  fleetLaneProcessesByProvider?: Record<string, number>;
  providerMaxConcurrent?: number;
}

export interface FleetResourceBudget {
  profile: FleetSupervisorProfile;
  requestedLanes: number;
  recommendedMaxConcurrent: number;
  blocked: boolean;
  launchStaggerMs: number;
  checkinTimeoutMinutes: number;
  assumptions: {
    reserveMemoryBytes: number;
    estimatedLaneMemoryBytes: number;
    profileMaxConcurrent: number;
  };
  limits: {
    requested: number;
    profile: number;
    cpu: number;
    memory: number;
    existingProcesses: number;
    provider?: number;
    override?: number;
  };
  resources: FleetSystemResources;
  warnings: string[];
}

export interface FleetCapacityHysteresisState {
  currentLimit: number;
  calmSamples: number;
  expansionTarget?: number;
}

export interface FleetRuntimeCapacityResult {
  limit: number;
  sampledLimit: number;
  state: FleetCapacityHysteresisState;
}

export interface FleetSupervisorLanePlan {
  index: number;
  title: string;
  laneRole?: string;
  fleetCategory?: string;
  assignedSurface?: string;
  providerAdapter?: string;
  ownershipBundles?: string[];
  laneClaims: string[];
  readOnlyLikely: boolean;
  warnings: string[];
}

export interface FleetSupervisorPlan {
  kind: "fleet-supervisor-plan.v1";
  generatedAt: string;
  profile: FleetSupervisorProfile;
  laneCount: number;
  resourceBudget: FleetResourceBudget;
  lanes: FleetSupervisorLanePlan[];
  waves: Array<{ index: number; laneIndices: number[] }>;
  manifestPath?: string;
  warnings: string[];
}

interface ProfileConfig {
  profileMaxConcurrent: number;
  reserveMemoryBytes: number;
  estimatedLaneMemoryBytes: number;
  launchStaggerMs: number;
  checkinTimeoutMinutes: number;
  loadRatioSoftLimit: number;
}

const GIB = 1024 ** 3;

/** Linux needs pressure on both swap and available RAM; macOS expands swap dynamically. */
export function hasCriticalSwapPressure(resources: Pick<FleetSystemResources, "swapTotalBytes" | "swapUsedBytes" | "swapPressurePlatform" | "totalMemoryBytes" | "freeMemoryBytes">): boolean {
  const { swapTotalBytes, swapUsedBytes, totalMemoryBytes, freeMemoryBytes, swapPressurePlatform } = resources;
  const capacity = swapPressurePlatform === "darwin" ? totalMemoryBytes : swapTotalBytes;
  const criticalSwap = swapTotalBytes !== undefined && swapUsedBytes !== undefined && capacity !== undefined
    && Number.isFinite(swapTotalBytes) && Number.isFinite(swapUsedBytes) && Number.isFinite(capacity)
    && swapTotalBytes > 0 && capacity > 0 && swapUsedBytes >= 0 && swapUsedBytes <= swapTotalBytes
    && swapUsedBytes / capacity >= 0.9;
  if (!criticalSwap || swapPressurePlatform === "darwin") return criticalSwap;
  // Unknown or invalid memory metrics keep the swap-only rule fail safe.
  if (freeMemoryBytes === undefined || !Number.isFinite(freeMemoryBytes) || freeMemoryBytes < 0
    || totalMemoryBytes === undefined || !Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0
    || freeMemoryBytes > totalMemoryBytes) return true;
  return freeMemoryBytes < Math.min(totalMemoryBytes * 0.1, GIB);
}

const PROFILE_CONFIG: Record<FleetSupervisorProfile, ProfileConfig> = {
  laptop_safe: {
    profileMaxConcurrent: 3,
    reserveMemoryBytes: 2 * GIB,
    estimatedLaneMemoryBytes: 2 * GIB,
    launchStaggerMs: 5_000,
    checkinTimeoutMinutes: 5,
    loadRatioSoftLimit: 0.75
  },
  workstation: {
    profileMaxConcurrent: 8,
    reserveMemoryBytes: 4 * GIB,
    estimatedLaneMemoryBytes: Math.floor(1.5 * GIB),
    launchStaggerMs: 3_000,
    checkinTimeoutMinutes: 5,
    loadRatioSoftLimit: 0.85
  },
  server: {
    profileMaxConcurrent: 16,
    reserveMemoryBytes: 8 * GIB,
    estimatedLaneMemoryBytes: Math.floor(1.25 * GIB),
    launchStaggerMs: 2_000,
    checkinTimeoutMinutes: 5,
    loadRatioSoftLimit: 0.95
  },
  manual: {
    profileMaxConcurrent: 50,
    reserveMemoryBytes: GIB,
    estimatedLaneMemoryBytes: GIB,
    launchStaggerMs: 2_000,
    checkinTimeoutMinutes: 5,
    loadRatioSoftLimit: 0.95
  }
};

// Rank and role ladder both come from fleet-lanes: the supervisor judges an explicit override
// against the effort the preset would actually resolve, so the two can never disagree.
const REASONING_RANK = new Map<string, number>(
  CODEX_FLEET_REASONING_EFFORTS.map((effort, index): [string, number] => [effort, index])
);

export function normalizeFleetSupervisorProfile(value: unknown): FleetSupervisorProfile {
  if (value === undefined || value === null || value === "") return "laptop_safe";
  const candidate = String(value);
  if ((FLEET_SUPERVISOR_PROFILES as readonly string[]).includes(candidate)) return candidate as FleetSupervisorProfile;
  throw new Error(`fleet profile must be one of: ${FLEET_SUPERVISOR_PROFILES.join(", ")}.`);
}

function finitePositiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function finiteNonNegativeInteger(value: number | undefined, fallback = 0): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function capAtLeastZero(value: number): number {
  return Math.max(0, Math.floor(value));
}

function computeCpuLimit(profile: FleetSupervisorProfile, cpuCount: number): number {
  if (profile === "laptop_safe") return Math.max(1, Math.floor(cpuCount / 2));
  if (profile === "workstation") return Math.max(1, cpuCount - 2);
  if (profile === "server") return Math.max(1, cpuCount * 2);
  return Math.max(1, cpuCount * 2);
}

function computeMemoryLimit(config: ProfileConfig, freeMemoryBytes: number | undefined): number {
  if (freeMemoryBytes === undefined || !Number.isFinite(freeMemoryBytes) || freeMemoryBytes <= 0) return config.profileMaxConcurrent;
  const available = Math.max(0, freeMemoryBytes - config.reserveMemoryBytes);
  return Math.floor(available / config.estimatedLaneMemoryBytes);
}

export function computeFleetResourceBudget(input: {
  profile?: FleetSupervisorProfile | string;
  requestedLanes: number;
  resources?: FleetSystemResources;
  maxConcurrentOverride?: number;
}): FleetResourceBudget {
  const profile = normalizeFleetSupervisorProfile(input.profile);
  const config = PROFILE_CONFIG[profile];
  const resources = input.resources ?? {};
  const requested = finiteNonNegativeInteger(input.requestedLanes);
  const cpuCount = finitePositiveInteger(resources.cpuCount, 1);
  const existingCodexProcesses = finiteNonNegativeInteger(resources.existingCodexProcesses);
  const usesGenericFleetProcesses = resources.existingFleetLaneProcesses !== undefined;
  const existingFleetLaneProcesses = usesGenericFleetProcesses
    ? finiteNonNegativeInteger(resources.existingFleetLaneProcesses)
    : existingCodexProcesses;
  const providerLimit = resources.providerMaxConcurrent !== undefined
    ? finiteNonNegativeInteger(resources.providerMaxConcurrent)
    : undefined;
  const overrideLimit = input.maxConcurrentOverride !== undefined
    ? finitePositiveInteger(input.maxConcurrentOverride, 1)
    : undefined;
  const warnings: string[] = [];

  let cpuLimit = computeCpuLimit(profile, cpuCount);
  const memoryLimit = computeMemoryLimit(config, resources.freeMemoryBytes);
  let processLimit = capAtLeastZero(config.profileMaxConcurrent - existingFleetLaneProcesses);

  if (resources.freeMemoryBytes === undefined) {
    warnings.push("free memory unavailable; memory cap uses the profile maximum.");
  } else if (memoryLimit < requested) {
    warnings.push("free memory constrains local fleet concurrency.");
  }

  if (usesGenericFleetProcesses && existingFleetLaneProcesses > 0) {
    const byProvider = Object.entries(resources.fleetLaneProcessesByProvider ?? {})
      .filter(([, count]) => Number.isFinite(count) && count >= 0)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([provider, count]) => `${provider}: ${Math.floor(count)}`);
    const suffix = byProvider.length > 0 ? ` (${byProvider.join(", ")})` : "";
    warnings.push(`detected ${existingFleetLaneProcesses} active fleet lane process(es)${suffix}; local launch capacity is reduced.`);
  } else if (existingCodexProcesses > 0) {
    warnings.push(`detected ${existingCodexProcesses} active Codex exec lane(s); local launch capacity is reduced.`);
  }

  if (usesGenericFleetProcesses && resources.ignoredFleetLaneProcesses !== undefined && resources.ignoredFleetLaneProcesses > 0) {
    const details: string[] = [];
    if (resources.staleFleetLaneProcesses !== undefined && resources.staleFleetLaneProcesses > 0) {
      details.push(`${resources.staleFleetLaneProcesses} stale`);
    }
    if (resources.zombieFleetLaneProcesses !== undefined && resources.zombieFleetLaneProcesses > 0) {
      details.push(`${resources.zombieFleetLaneProcesses} zombie`);
    }
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    warnings.push(`ignored ${resources.ignoredFleetLaneProcesses} inactive fleet lane process(es)${suffix}; they are diagnostics, not launch capacity.`);
  } else if (resources.ignoredCodexProcesses !== undefined && resources.ignoredCodexProcesses > 0) {
    const details: string[] = [];
    if (resources.staleCodexProcesses !== undefined && resources.staleCodexProcesses > 0) {
      details.push(`${resources.staleCodexProcesses} stale`);
    }
    if (resources.zombieCodexProcesses !== undefined && resources.zombieCodexProcesses > 0) {
      details.push(`${resources.zombieCodexProcesses} zombie`);
    }
    const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
    warnings.push(`ignored ${resources.ignoredCodexProcesses} inactive Codex exec process(es)${suffix}; they are diagnostics, not launch capacity.`);
  }

  if (resources.loadAverage1m !== undefined && Number.isFinite(resources.loadAverage1m) && resources.loadAverage1m / cpuCount > config.loadRatioSoftLimit) {
    cpuLimit = Math.min(cpuLimit, 1);
    warnings.push("current CPU load is high; launch concurrency capped to one lane.");
  }

  if (hasCriticalSwapPressure(resources)) {
    cpuLimit = 0;
    processLimit = 0;
    warnings.push("swap pressure is critical; local fleet launch is blocked.");
  }

  if (resources.thermalPressure === "serious") {
    cpuLimit = Math.min(cpuLimit, 1);
    processLimit = Math.min(processLimit, 1);
    warnings.push("thermal pressure is serious; launch concurrency capped to one lane.");
  } else if (resources.thermalPressure === "critical") {
    cpuLimit = 0;
    processLimit = 0;
    warnings.push("thermal pressure is critical; local fleet launch is blocked.");
  }

  if (resources.batteryCharging === false && resources.batteryPercent !== undefined) {
    if (resources.batteryPercent <= 10) {
      cpuLimit = 0;
      processLimit = 0;
      warnings.push("battery is critically low and not charging; local fleet launch is blocked.");
    } else if (resources.batteryPercent <= 25) {
      cpuLimit = Math.min(cpuLimit, 1);
      processLimit = Math.min(processLimit, 1);
      warnings.push("battery is low and not charging; launch concurrency capped to one lane.");
    }
  }

  if (profile === "manual" && overrideLimit === undefined) {
    warnings.push("manual profile selected without --maxConcurrent; profile cap is permissive but resource guards still apply.");
  }

  const limits = {
    requested,
    profile: config.profileMaxConcurrent,
    cpu: cpuLimit,
    memory: memoryLimit,
    existingProcesses: processLimit,
    ...(providerLimit !== undefined ? { provider: providerLimit } : {}),
    ...(overrideLimit !== undefined ? { override: overrideLimit } : {})
  };
  const candidates = [requested, config.profileMaxConcurrent, cpuLimit, memoryLimit, processLimit];
  if (providerLimit !== undefined) candidates.push(providerLimit);
  if (overrideLimit !== undefined) candidates.push(overrideLimit);
  const recommendedMaxConcurrent = requested === 0 ? 0 : Math.max(0, Math.min(...candidates));

  return {
    profile,
    requestedLanes: requested,
    recommendedMaxConcurrent,
    blocked: requested > 0 && recommendedMaxConcurrent < 1,
    launchStaggerMs: config.launchStaggerMs,
    checkinTimeoutMinutes: config.checkinTimeoutMinutes,
    assumptions: {
      reserveMemoryBytes: config.reserveMemoryBytes,
      estimatedLaneMemoryBytes: config.estimatedLaneMemoryBytes,
      profileMaxConcurrent: config.profileMaxConcurrent
    },
    limits,
    resources: {
      ...resources,
      cpuCount,
      existingCodexProcesses,
      ...(usesGenericFleetProcesses ? { existingFleetLaneProcesses } : {})
    },
    warnings
  };
}

/**
 * Re-evaluate mutable host capacity without moving the fleet's declared
 * policy/provider/operator/profile ceilings. Capacity reductions apply on the
 * first sample; expansion requires consecutive equal calm samples.
 */
export function reevaluateFleetRuntimeCapacity(input: {
  baseline: FleetResourceBudget;
  resources: FleetSystemResources;
  activeLocalLanes: number;
  policyMaxConcurrent?: number;
  state: FleetCapacityHysteresisState;
  calmSamplesRequired?: number;
}): FleetRuntimeCapacityResult {
  const activeLocalLanes = finiteNonNegativeInteger(input.activeLocalLanes);
  const usesGenericFleetProcesses = input.resources.existingFleetLaneProcesses !== undefined;
  const externalProcesses = Math.max(
    0,
    finiteNonNegativeInteger(
      usesGenericFleetProcesses
        ? input.resources.existingFleetLaneProcesses
        : input.resources.existingCodexProcesses
    ) - activeLocalLanes
  );
  const sampled = computeFleetResourceBudget({
    profile: input.baseline.profile,
    requestedLanes: input.baseline.requestedLanes,
    resources: {
      ...input.resources,
      ...(usesGenericFleetProcesses
        ? { existingFleetLaneProcesses: externalProcesses }
        : { existingCodexProcesses: externalProcesses }),
      providerMaxConcurrent: input.baseline.limits.provider
    },
    maxConcurrentOverride: input.baseline.limits.override
  });
  const immutableCeilings = [
    input.baseline.limits.requested,
    input.baseline.limits.profile,
    input.baseline.limits.provider,
    input.baseline.limits.override,
    input.policyMaxConcurrent
  ].filter((value): value is number => value !== undefined && Number.isFinite(value));
  const sampledLimit = Math.max(0, Math.min(
    ...immutableCeilings,
    sampled.limits.cpu,
    activeLocalLanes + sampled.limits.memory,
    sampled.limits.existingProcesses
  ));
  const currentLimit = finiteNonNegativeInteger(input.state.currentLimit);
  if (sampledLimit <= currentLimit) {
    return {
      limit: sampledLimit,
      sampledLimit,
      state: { currentLimit: sampledLimit, calmSamples: 0 }
    };
  }

  const previousCalmSamples = Number.isFinite(input.state.calmSamples) ? input.state.calmSamples : 0;
  const calmSamples = input.state.expansionTarget === sampledLimit ? previousCalmSamples + 1 : 1;
  const required = input.calmSamplesRequired !== undefined && Number.isFinite(input.calmSamplesRequired)
    ? Math.max(1, Math.floor(input.calmSamplesRequired))
    : 2;
  if (calmSamples < required) {
    return {
      limit: currentLimit,
      sampledLimit,
      state: { currentLimit, calmSamples, expansionTarget: sampledLimit }
    };
  }
  return {
    limit: sampledLimit,
    sampledLimit,
    state: { currentLimit: sampledLimit, calmSamples: 0 }
  };
}

function splitCsv(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function expandFleetLaneOwnershipBundles(
  ownershipBundles: readonly string[],
  explicitClaims: readonly string[] = []
): string[] {
  const claims = new Set(explicitClaims.map((claim) => claim.trim()).filter(Boolean));
  for (const bundle of ownershipBundles) {
    const name = bundle.trim();
    const bundleClaims = FLEET_LANE_OWNERSHIP_BUNDLES[name as FleetLaneOwnershipBundleName];
    if (!bundleClaims) {
      throw new Error(
        `unknown fleet ownership bundle ${JSON.stringify(name)}; expected one of: ${Object.keys(FLEET_LANE_OWNERSHIP_BUNDLES).join(", ")}.`
      );
    }
    for (const claim of bundleClaims) claims.add(claim);
  }
  return [...claims];
}

export function parseFleetSupervisorLanes(value: unknown, defaults: { laneRole?: string; fleetCategory?: string } = {}): FleetSupervisorLaneInput[] {
  if (!Array.isArray(value)) throw new Error("fleet lanes input must be a JSON array.");
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`fleet lane ${index} must be an object.`);
    }
    const record = item as Record<string, unknown>;
    const instructions = typeof record.content === "string"
      ? record.content
      : typeof record.instructions === "string"
        ? record.instructions
        : "";
    if (!instructions.trim()) throw new Error(`fleet lane ${index} requires content or instructions.`);
    const explicitClaims = Array.isArray(record.laneClaims)
      ? record.laneClaims.map((claim) => String(claim).trim()).filter(Boolean)
      : typeof record.laneClaims === "string"
        ? splitCsv(record.laneClaims)
        : [];
    const ownershipBundles = Array.isArray(record.ownershipBundles)
      ? record.ownershipBundles.map((bundle) => String(bundle).trim()).filter(Boolean)
      : typeof record.ownershipBundles === "string"
        ? splitCsv(record.ownershipBundles)
        : [];
    const laneClaims = expandFleetLaneOwnershipBundles(ownershipBundles, explicitClaims);
    return {
      instructions,
      assignedActorId: typeof record.assignedActor === "string"
        ? record.assignedActor
        : typeof record.assignedActorId === "string"
          ? record.assignedActorId
          : undefined,
      assignedSurface: typeof record.assignedSurface === "string" ? record.assignedSurface : undefined,
      providerAdapter: typeof record.providerAdapter === "string" ? record.providerAdapter : undefined,
      model: typeof record.model === "string" ? record.model : undefined,
      tier: typeof record.tier === "string"
        ? record.tier
        : typeof record.reasoning === "string"
          ? record.reasoning
          : undefined,
      laneRole: typeof record.laneRole === "string"
        ? record.laneRole
        : typeof record.fleetRole === "string"
          ? record.fleetRole
          : typeof record.role === "string"
            ? record.role
            : defaults.laneRole,
      fleetCategory: typeof record.fleetCategory === "string"
        ? record.fleetCategory
        : typeof record.category === "string"
          ? record.category
          : defaults.fleetCategory,
      ownershipBundles,
      laneClaims,
      styleContract: parseLaneStyleContractSetting(record.styleContract, `fleet lane ${index}`),
      metadata: optionalRecord(record.metadata),
      context: optionalRecord(record.context)
    };
  });
}

function laneTitle(instructions: string): string {
  const normalized = instructions.replace(/\s+/g, " ").trim();
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

// G200: a brief that names a path which does not exist ("packages/core/src/skill-hint-feedback.ts")
// sent a lane hunting for a file that was never in the tree, and nothing between authoring and
// spawn checked. Extract the repo-relative paths a lane's instructions and laneClaims mention so
// `fleet plan` can preflight them against the base tree.
const LANE_PATH_TOKEN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._*?[\]{}-]+)+$/;
const LANE_PATH_TRAILING_PUNCTUATION = /[.,;:!?)\]}'"`]+$/;
const MAX_LANE_PATH_WARNINGS = 5;

export function extractLaneReferencedPaths(sources: Array<string | undefined>): string[] {
  const found = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const rawToken of source.split(/[\s`'"(),<>|]+/)) {
      // Drop URLs and anchors before shape-matching, and trim a file:line reference.
      if (!rawToken || rawToken.includes("://")) continue;
      const token = rawToken
        .replace(LANE_PATH_TRAILING_PUNCTUATION, "")
        .replace(/#.*$/, "")
        .replace(/:\d+(?::\d+)?$/, "");
      if (!token || !LANE_PATH_TOKEN.test(token)) continue;
      const candidate = fleetLaneClaimStaticPrefix(token);
      // A bare wildcard prefix ("apps/") carries no claim about a specific file.
      if (!candidate || !candidate.includes("/")) continue;
      found.add(candidate);
    }
  }
  return [...found].sort();
}

/** Deepest ancestor of `path` that the predicate says exists, for a "did you mean" hint. */
function nearestExistingAncestor(path: string, pathExists: (value: string) => boolean): string | undefined {
  const segments = path.split("/");
  for (let depth = segments.length - 1; depth > 0; depth -= 1) {
    const ancestor = segments.slice(0, depth).join("/");
    if (pathExists(ancestor)) return ancestor;
  }
  return undefined;
}

export function missingLanePathWarnings(
  lane: Pick<FleetSupervisorLaneInput, "instructions" | "laneClaims">,
  pathExists: (repoRelativePath: string) => boolean
): string[] {
  const missing = extractLaneReferencedPaths([lane.instructions, ...(lane.laneClaims ?? [])])
    .filter((path) => !pathExists(path));
  return missing.slice(0, MAX_LANE_PATH_WARNINGS).map((path) => {
    const nearest = nearestExistingAncestor(path, pathExists);
    // Deliberately a warning, not a failure: a brief may legitimately name a file the lane is
    // meant to CREATE. The warning exists so that case is stated rather than assumed.
    const remedy = "Fix the brief before spawning, or confirm the lane is meant to create it.";
    return nearest
      ? `references ${path}, which does not exist in the base tree (nearest existing path: ${nearest}). ${remedy}`
      : `references ${path}, which does not exist in the base tree. ${remedy}`;
  }).concat(
    missing.length > MAX_LANE_PATH_WARNINGS
      ? [`references ${missing.length - MAX_LANE_PATH_WARNINGS} further path(s) that do not exist in the base tree.`]
      : []
  );
}

function laneWarnings(
  lane: FleetSupervisorLaneInput,
  index: number,
  seenClaims: Map<string, number>,
  pathExists?: (repoRelativePath: string) => boolean
): string[] {
  const warnings: string[] = [];
  if (pathExists) warnings.push(...missingLanePathWarnings(lane, pathExists));
  if (lane.laneClaims.length > 0) {
    const uncovered = extractLaneReferencedPaths([lane.instructions])
      .filter((filePath) => !fleetLaneClaimCoversPath({ filePath, laneClaims: lane.laneClaims }));
    warnings.push(...uncovered.slice(0, MAX_LANE_PATH_WARNINGS).map((filePath) =>
      `references ${filePath}, which is outside laneClaims. Widen claims before spawning or revise the brief.`
    ));
    if (uncovered.length > MAX_LANE_PATH_WARNINGS) {
      warnings.push(`references ${uncovered.length - MAX_LANE_PATH_WARNINGS} further path(s) outside laneClaims.`);
    }
  }
  const role = lane.laneRole;
  const normalizedRole = normalizeFleetLaneRole(role);
  if (role && fleetLaneRoleIsReadOnly(role) === false && lane.laneClaims.length === 0) {
    warnings.push("writable fleet lane has no laneClaims; delegate-batch will reject it.");
  }
  const explicitReasoning = lane.providerAdapter?.split("/")[2] ?? lane.tier;
  const defaultReasoning = normalizedRole ? fleetLaneRoleReasoningEffort(normalizedRole) : undefined;
  if (
    role &&
    explicitReasoning &&
    defaultReasoning &&
    (REASONING_RANK.get(explicitReasoning) ?? -1) > (REASONING_RANK.get(defaultReasoning) ?? -1)
  ) {
    warnings.push(
      `explicit ${explicitReasoning} reasoning exceeds the ${role} preset (${defaultReasoning}); this increases Codex limit usage and should carry an operator-approved reason.`
    );
  }
  for (const claim of lane.laneClaims) {
    const previous = seenClaims.get(claim);
    if (previous !== undefined) warnings.push(`lane claim also appears in lane ${previous}.`);
    else seenClaims.set(claim, index);
  }
  return warnings;
}

export function buildFleetSupervisorPlan(input: {
  lanes: FleetSupervisorLaneInput[];
  profile?: FleetSupervisorProfile | string;
  resources?: FleetSystemResources;
  maxConcurrentOverride?: number;
  manifestPath?: string;
  /**
   * G200: repo-relative existence check for the paths a lane's brief names. Supplied by the
   * CLI (rooted at the plan's repoRoot); omitted callers keep the pre-G200 behavior of not
   * preflighting paths at all.
   */
  pathExists?: (repoRelativePath: string) => boolean;
  now?: string;
}): FleetSupervisorPlan {
  const generatedAt = input.now ?? new Date().toISOString();
  const resourceBudget = computeFleetResourceBudget({
    profile: input.profile,
    requestedLanes: input.lanes.length,
    resources: input.resources,
    maxConcurrentOverride: input.maxConcurrentOverride
  });
  const seenClaims = new Map<string, number>();
  const lanes = input.lanes.map((lane, index): FleetSupervisorLanePlan => {
    const role = lane.laneRole;
    const normalizedRole = normalizeFleetLaneRole(role);
    return {
      index,
      title: laneTitle(lane.instructions),
      laneRole: role,
      fleetCategory: lane.fleetCategory,
      assignedSurface: lane.assignedSurface,
      providerAdapter: lane.providerAdapter,
      ownershipBundles: lane.ownershipBundles,
      laneClaims: lane.laneClaims,
      readOnlyLikely: normalizedRole ? fleetLaneRoleIsReadOnly(normalizedRole) === true : false,
      warnings: laneWarnings(lane, index, seenClaims, input.pathExists)
    };
  });
  const maxPerWave = resourceBudget.recommendedMaxConcurrent;
  const waves = maxPerWave > 0
    ? Array.from({ length: Math.ceil(lanes.length / maxPerWave) }, (_, waveIndex) => ({
        index: waveIndex,
        laneIndices: lanes.slice(waveIndex * maxPerWave, waveIndex * maxPerWave + maxPerWave).map((lane) => lane.index)
      }))
    : [];
  const warnings = [
    ...resourceBudget.warnings,
    ...lanes.flatMap((lane) => lane.warnings.map((warning) => `lane ${lane.index}: ${warning}`))
  ];
  if (resourceBudget.blocked) warnings.push("resource governor blocked local launch; reduce concurrency, wait for resources, or use remote workers.");
  return {
    kind: "fleet-supervisor-plan.v1",
    generatedAt,
    profile: resourceBudget.profile,
    laneCount: lanes.length,
    resourceBudget,
    lanes,
    waves,
    manifestPath: input.manifestPath,
    warnings
  };
}
