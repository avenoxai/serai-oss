import { knobNumber } from "../tuning/index.js";
import type { HubTuning } from "../tuning/types.js";

export const contextFramePurposes = ["boot", "reanchor", "gate", "delegate", "liveness"] as const;

export type ContextFramePurpose = typeof contextFramePurposes[number];

const purposeSet = new Set<string>(contextFramePurposes);

/**
 * The frame purposes for which the live external-memory (mem0) leg runs. Boot is the latency-
 * critical first turn; `reanchor` re-grounds a running agent mid-session and is just as
 * latency-sensitive (ctx-audit-v1 P2c). Every other purpose (gate / delegate / liveness) is a
 * cheap structural read that never pays a network round-trip for external recall. Both the host
 * pre-check (contextInputWantsExternalMemory) and the mem0-live-search engine gate on this set,
 * and mem0DeadlineForFramePurpose gives exactly these purposes the snappy best-effort deadline.
 */
export const externalMemoryLiveSearchPurposes: ReadonlySet<string> = new Set<string>(["boot", "reanchor"]);

export function normalizeContextFramePurpose(value: unknown): ContextFramePurpose | undefined {
  return typeof value === "string" && purposeSet.has(value) ? value as ContextFramePurpose : undefined;
}

export function retrievalSkippedByPurpose(purpose: ContextFramePurpose | undefined, knownStateHash?: string): boolean {
  return purpose === "gate" || purpose === "liveness" || purpose === "delegate" || (purpose === "reanchor" && Boolean(knownStateHash));
}

export function defaultMaxFrameTokensForPurpose(
  purpose: ContextFramePurpose | undefined,
  warmContract: boolean,
  tuning?: HubTuning,
  include?: readonly string[]
): number | undefined {
  switch (purpose) {
    case "boot":
      return warmContract ? knobNumber("frame.bootWarmMaxTokens", tuning) : knobNumber("frame.bootColdMaxTokens", tuning);
    case "reanchor":
      return knobNumber("frame.reanchorMaxTokens", tuning);
    case "gate":
    case "liveness":
      // The STRUCTURED frame uses the structured ceiling (its JSON floor is ~800-1600,
      // far above the compact-card budget). renderCompactContextFrame separately reads
      // frame.gateMaxTokens for the text-card diagnostic and does not call this.
      return knobNumber("frame.gateStructuredMaxTokens", tuning);
    case "delegate":
      return knobNumber("delegate.contextTokenCap", tuning);
    default:
      // Explicit section/resource reads must return the requested section intact.
      // Only automatic purposeless frames inherit this opt-in fallback; explicit
      // purposes and maxFrameTokens retain their existing budget semantics.
      if (include?.length) return undefined;
      if ((!tuning || tuning.knobs["frame.implicitPurposeBudgetEnabled"]) &&
          knobNumber("frame.implicitPurposeBudgetEnabled", tuning) > 0) {
        return warmContract ? knobNumber("frame.bootWarmMaxTokens", tuning) : knobNumber("frame.bootColdMaxTokens", tuning);
      }
      return undefined;
  }
}

export const MICRO_AGENT_CONTRACT_TEXT =
  "Route external, destructive, and credentialed tools through Serai's governed tool route. " +
  "Never write secrets or durable memory to local files; use vault:// references and hub memory. " +
  "Close every session with hook-stop plus skill-forge, or record no_skill_reason.";
