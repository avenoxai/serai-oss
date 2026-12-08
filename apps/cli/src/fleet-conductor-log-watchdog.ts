import {
  mutateFleetManifest,
  readFleetLaneExitStatus,
  type FleetManifest
} from "./fleet-supervisor.js";

export function fleetConductorErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface FleetLaneLogWatchdogObservation {
  episodeKey: string;
  logBytes: number;
  unchangedSince: string;
  stallEmitted: boolean;
}

export function observeFleetLaneLogWatchdog(input: {
  checkedAt: string;
  spawnedAt?: string;
  logBytes?: number;
  logStallMinutes: number;
  previous?: FleetLaneLogWatchdogObservation;
  rebaseline?: boolean;
  terminal?: boolean;
}): { observation?: FleetLaneLogWatchdogObservation; stalled: boolean } {
  if (input.terminal || input.logBytes === undefined || !Number.isFinite(input.logBytes) || input.logBytes < 0) {
    return { observation: input.previous, stalled: false };
  }
  const checkedAtMs = Date.parse(input.checkedAt);
  if (!Number.isFinite(checkedAtMs)) return { observation: input.previous, stalled: false };
  const episodeKey = input.spawnedAt ?? "unspawned";
  const previous = input.previous?.episodeKey === episodeKey ? input.previous : undefined;
  if (input.rebaseline || !previous || !Number.isFinite(Date.parse(previous.unchangedSince))) {
    return {
      observation: { episodeKey, logBytes: input.logBytes, unchangedSince: input.checkedAt, stallEmitted: false },
      stalled: false
    };
  }
  if (input.logBytes > previous.logBytes) {
    return {
      observation: { episodeKey, logBytes: input.logBytes, unchangedSince: input.checkedAt, stallEmitted: false },
      stalled: false
    };
  }
  const observation = input.logBytes === previous.logBytes ? previous : { ...previous, logBytes: input.logBytes };
  if (observation.stallEmitted) return { observation, stalled: false };
  const stalled = checkedAtMs - Date.parse(observation.unchangedSince) >= input.logStallMinutes * 60_000;
  return { observation: stalled ? { ...observation, stallEmitted: true } : observation, stalled };
}

export function fleetLaneLogGrowthDeltaBytes(input: {
  logBytes?: number;
  previous?: FleetLaneLogWatchdogObservation;
}): number | undefined {
  if (input.previous === undefined) return undefined;
  if (input.logBytes === undefined || !Number.isFinite(input.logBytes) || input.logBytes < 0) return undefined;
  return input.logBytes - input.previous.logBytes;
}

export function fleetLaneLogGrowthVetoesKill(input: {
  logBytes?: number;
  previous?: FleetLaneLogWatchdogObservation;
  processExited?: boolean;
}): boolean {
  if (input.processExited === true) return false;
  const delta = fleetLaneLogGrowthDeltaBytes(input);
  return delta !== undefined && delta > 0;
}

export interface LaneLogSample {
  logBytes: number;
  observedAt: string;
}

interface LaneLogWatchdogDeps {
  readLaneLogBytes: (lane: FleetManifest["lanes"][number]) => number | undefined;
  now: () => string;
  logStallMinutes: number;
  resume: boolean;
  manifestPath: string;
  getManifest: () => FleetManifest;
  setManifest: (manifest: FleetManifest) => void;
}

export function createLaneLogWatchdog(deps: LaneLogWatchdogDeps) {
  // Resume re-baselines the watchdog rather than replaying pre-crash quiet time.
  const observations = new Map<string, FleetLaneLogWatchdogObservation>();
  // Capture growth before advancing the observation; spend it on one stall only.
  const lanesWithGrowingLogs = new Set<string>();
  const vetoNoticed = new Set<string>();

  const baseline = (
    lane: FleetManifest["lanes"][number],
    episodeKey: string
  ): FleetLaneLogWatchdogObservation | undefined => {
    if (lane.lastObservedLogBytes === undefined || !lane.lastObservedAt) return undefined;
    return { episodeKey, logBytes: lane.lastObservedLogBytes, unchangedSince: lane.lastObservedAt, stallEmitted: false };
  };

  const previous = (
    lane: FleetManifest["lanes"][number],
    episodeKey: string
  ): FleetLaneLogWatchdogObservation | undefined => {
    const stored = observations.get(lane.laneId);
    if (stored?.episodeKey === episodeKey) return stored;
    if (deps.resume) return undefined;
    return baseline(lane, episodeKey);
  };

  const vetoPrevious = (
    lane: FleetManifest["lanes"][number],
    episodeKey: string
  ): FleetLaneLogWatchdogObservation | undefined => previous(lane, episodeKey) ?? baseline(lane, episodeKey);

  const persist = (samples: ReadonlyMap<string, LaneLogSample>): void => {
    if (samples.size === 0) return;
    // Always read the live conductor manifest. Adopting the disk copy would lose
    // unpersisted spawns or concurrent supervisor state (BL-1743).
    const currentManifest = deps.getManifest();
    let changed = false;
    const patch = (lane: FleetManifest["lanes"][number]): FleetManifest["lanes"][number] => {
      const sample = samples.get(lane.laneId);
      if (!sample || (lane.lastObservedLogBytes === sample.logBytes && lane.lastObservedAt === sample.observedAt)) {
        return lane;
      }
      changed = true;
      return { ...lane, lastObservedLogBytes: sample.logBytes, lastObservedAt: sample.observedAt };
    };
    const lanes = currentManifest.lanes.map(patch);
    if (!changed) return;
    deps.setManifest({ ...currentManifest, lanes });
    try {
      mutateFleetManifest(deps.manifestPath, (current) => ({ ...current, lanes: current.lanes.map(patch) }));
    } catch (error) {
      // A contended manifest lock must not take down the liveness pass.
      process.stderr.write(
        `[serai] fleet-conductor could not persist lane log observations (retrying next pass): ${fleetConductorErrorMessage(error)}\n`
      );
    }
  };

  const growthVetoesStall = (laneId: string): boolean => {
    const lane = deps.getManifest().lanes.find((item) => item.laneId === laneId);
    // Wrapper exit proof outranks log heuristics, including pending growth credit.
    if (lane && readFleetLaneExitStatus(lane).present) {
      lanesWithGrowingLogs.delete(laneId);
      return false;
    }
    if (lanesWithGrowingLogs.delete(laneId)) return true;
    if (!lane) return false;
    const episodeKey = lane.spawnedAt ?? "unspawned";
    const logBytes = deps.readLaneLogBytes(lane);
    if (!fleetLaneLogGrowthVetoesKill({ logBytes, previous: vetoPrevious(lane, episodeKey) })) return false;
    const checkedAt = deps.now();
    const observed = observeFleetLaneLogWatchdog({
      checkedAt,
      spawnedAt: lane.spawnedAt,
      logBytes,
      logStallMinutes: deps.logStallMinutes,
      previous: previous(lane, episodeKey),
      rebaseline: deps.resume && !observations.has(laneId)
    });
    if (observed.observation) observations.set(laneId, observed.observation);
    if (logBytes !== undefined) persist(new Map([[laneId, { logBytes, observedAt: checkedAt }]]));
    return true;
  };

  const sampleForLiveness = (
    manifestLane: FleetManifest["lanes"][number],
    laneId: string,
    spawnedAt: string | undefined,
    checkedAt: string,
    processExited: boolean,
    readOnly: boolean
  ): { stalled: boolean; unchangedSince?: string; sampled?: LaneLogSample } => {
    if (readOnly) {
      observations.delete(laneId);
      lanesWithGrowingLogs.delete(laneId);
      vetoNoticed.delete(laneId);
      return { stalled: false };
    }
    const episodeKey = spawnedAt ?? "unspawned";
    const stored = observations.get(laneId);
    const prior = previous(manifestLane, episodeKey);
    const logBytes = deps.readLaneLogBytes(manifestLane);
    if (fleetLaneLogGrowthVetoesKill({ logBytes, previous: vetoPrevious(manifestLane, episodeKey), processExited })) {
      lanesWithGrowingLogs.add(laneId);
    } else {
      lanesWithGrowingLogs.delete(laneId);
      vetoNoticed.delete(laneId);
    }
    const result = observeFleetLaneLogWatchdog({
      checkedAt,
      spawnedAt,
      logBytes,
      logStallMinutes: deps.logStallMinutes,
      previous: prior,
      rebaseline: deps.resume && stored === undefined
    });
    if (result.observation) observations.set(laneId, result.observation);
    return {
      stalled: result.stalled,
      ...(result.observation ? { unchangedSince: result.observation.unchangedSince } : {}),
      ...(logBytes === undefined ? {} : { sampled: { logBytes, observedAt: checkedAt } })
    };
  };

  const forget = (laneId: string): void => {
    observations.delete(laneId);
    lanesWithGrowingLogs.delete(laneId);
    vetoNoticed.delete(laneId);
  };

  return {
    previous,
    vetoPrevious,
    growthVetoesStall,
    noteVetoOnce: (laneId: string): boolean => {
      if (vetoNoticed.has(laneId)) return false;
      vetoNoticed.add(laneId);
      return true;
    },
    sampleForLiveness,
    forget,
    persist
  };
}
