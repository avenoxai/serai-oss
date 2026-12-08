import type { HubTuningKnob } from "../types.js";

/**
 * Exact final-emission R profiles. Wave 1 only exposes these server-side values;
 * host adapters activate them after their real final-boundary fixtures are proven.
 */
export const emissionKnobs: Readonly<Record<string, HubTuningKnob<unknown>>> = Object.freeze({
  "emission.changedPromptMaxRawTokens": {
    value: 200,
    class: "T",
    mutable: true,
    bounds: { min: 20, max: 2_000, scale: "log" },
    subsystem: "emission",
    rationale: "Exact-R ceiling for useful changed-prompt context; zero permits a fully unchanged prompt to remain silent."
  },
  "emission.filesystemSessionStartColdMaxRawTokens": {
    value: 600,
    class: "T",
    mutable: true,
    bounds: { min: 100, max: 4_000, scale: "log" },
    subsystem: "emission",
    rationale: "Exact-R ceiling for the complete cold filesystem SessionStart projection, including wrappers and recovery."
  },
  "emission.filesystemSessionStartWarmMaxRawTokens": {
    value: 120,
    class: "T",
    mutable: true,
    bounds: { min: 20, max: 1_000, scale: "log" },
    subsystem: "emission",
    rationale: "Exact-R ceiling for a same-epoch warm filesystem SessionStart after the host proves warm-state continuity."
  },
  "emission.mcpEagerManifestMaxRawTokens": {
    value: 1_800,
    class: "T",
    mutable: true,
    bounds: { min: 100, max: 8_000, scale: "log" },
    subsystem: "emission",
    rationale: "Exact-R release target for the complete eager MCP tools/list manifest; publication changes remain T05-owned."
  },
  "emission.mcpSessionStartMaxRawTokens": {
    value: 4_000,
    class: "T",
    mutable: true,
    bounds: { min: 500, max: 16_000, scale: "log" },
    subsystem: "emission",
    rationale: "Compatibility-first exact-R ceiling for the complete structured MCP SessionStart projection, resolved server-side."
  }
});
