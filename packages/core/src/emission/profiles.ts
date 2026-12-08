import { knobNumber } from "../tuning/accessors.js";
import type { HubTuning } from "../tuning/types.js";
import type { EmissionProfile, EmissionProfileId } from "./types.js";

export const EMISSION_PROFILE_KNOBS: Readonly<Record<EmissionProfileId, string>> = Object.freeze({
  "filesystem-session-start-cold": "emission.filesystemSessionStartColdMaxRawTokens",
  "filesystem-session-start-warm": "emission.filesystemSessionStartWarmMaxRawTokens",
  "changed-prompt": "emission.changedPromptMaxRawTokens",
  "mcp-session-start": "emission.mcpSessionStartMaxRawTokens",
  "mcp-eager-manifest": "emission.mcpEagerManifestMaxRawTokens"
});

export function isEmissionProfileId(value: unknown): value is EmissionProfileId {
  return typeof value === "string" && Object.hasOwn(EMISSION_PROFILE_KNOBS, value);
}

export interface EmissionProfileRequest {
  /** Caller-controlled request may only tighten the server-side profile. */
  maxEmissionRawTokens?: number;
  maxModelVisibleBytes?: number;
  tuning?: HubTuning;
}

const EMISSION_PROFILE_INPUT_ERROR = "Invalid emission profile request";
const EMISSION_PROFILE_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "maxEmissionRawTokens", "maxModelVisibleBytes", "tuning"
]);

function captureEmissionProfileRequest(raw: EmissionProfileRequest): EmissionProfileRequest {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
    const prototype = Object.getPrototypeOf(raw);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
    const captured: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(raw)) {
      if (typeof key !== "string" || !EMISSION_PROFILE_REQUEST_KEYS.has(key)) {
        throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
      }
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
      }
      captured[key] = descriptor.value;
    }
    return Object.freeze({
      maxEmissionRawTokens: captured.maxEmissionRawTokens,
      maxModelVisibleBytes: captured.maxModelVisibleBytes,
      tuning: captured.tuning
    }) as EmissionProfileRequest;
  } catch {
    throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
  }
}

function finiteNonNegativeInteger(value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
  return Math.floor(value);
}

/** Resolve server-side and only let a caller tighten the R ceiling. */
export function resolveEmissionRawTokenCap(
  profileId: EmissionProfileId,
  callerRequestedRawTokens?: number,
  tuning?: HubTuning
): number {
  try {
    if (!isEmissionProfileId(profileId)) throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
    const serverCap = finiteNonNegativeInteger(knobNumber(EMISSION_PROFILE_KNOBS[profileId], tuning));
    if (callerRequestedRawTokens === undefined) return serverCap;
    return Math.min(serverCap, finiteNonNegativeInteger(callerRequestedRawTokens));
  } catch {
    throw new TypeError(EMISSION_PROFILE_INPUT_ERROR);
  }
}

export function resolveEmissionProfile(
  profileId: EmissionProfileId,
  rawOptions: EmissionProfileRequest = {}
): EmissionProfile {
  const options = captureEmissionProfileRequest(rawOptions);
  return {
    id: profileId,
    maxRawTokens: resolveEmissionRawTokenCap(profileId, options.maxEmissionRawTokens, options.tuning),
    maxModelVisibleBytes: options.maxModelVisibleBytes === undefined
      ? undefined
      : finiteNonNegativeInteger(options.maxModelVisibleBytes)
  };
}
