import { resolveFleetLanePolicy } from "./fleet-lanes.js";

// Style contracts are a property of the delegation CHANNEL, not the agent: a
// short output-register block injected into lane prompts so machine-facing
// prose stays information-dense while technical payload stays byte-exact.
// Distilled from the caveman/ponytail pattern after the style-lab-w0 paired
// experiment (fleets/style-lab-w0/): the six-line essence carries the win;
// tiers, markers, and tutorial bulk do not.

export const STYLE_CONTRACT_IDS = ["terse-v1"] as const;
export type StyleContractId = typeof STYLE_CONTRACT_IDS[number];

export type LaneStyleContractSetting = StyleContractId | "auto" | "off";
export type FleetStyleContractMode = "auto" | "on" | "off";

const TERSE_V1_TEXT = [
  "Applies to ALL prose you write in this lane (notes, questions, summaries, final report):",
  "- Respond terse. All technical substance stays; only filler dies.",
  "- Drop articles, pleasantries, and filler (just/really/basically). Fragments OK.",
  "- Code, commands, file paths, symbol names, identifiers, and error strings stay byte-exact. Never compress or paraphrase them.",
  "- Pattern: [thing] [state/action] [reason]. [next step].",
  "- Exceptions in normal prose: security warnings, irreversible-action confirmations, and genuine uncertainty — state your confidence explicitly instead of dropping it."
].join("\n");

const CONTRACT_TEXTS: Record<StyleContractId, string> = {
  "terse-v1": TERSE_V1_TEXT
};

export interface ResolvedStyleContract {
  id: StyleContractId;
  text: string;
}

export function isStyleContractId(value: string): value is StyleContractId {
  return (STYLE_CONTRACT_IDS as readonly string[]).includes(value);
}

export function parseLaneStyleContractSetting(value: unknown, context: string): LaneStyleContractSetting | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${context} styleContract must be a string when provided.`);
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === "auto" || normalized === "off" || isStyleContractId(normalized)) {
    return normalized as LaneStyleContractSetting;
  }
  throw new Error(
    `${context} styleContract '${value}' is not recognized; expected one of: auto, off, ${STYLE_CONTRACT_IDS.join(", ")}.`
  );
}

export function parseFleetStyleContractMode(value: unknown, context: string): FleetStyleContractMode {
  if (value === undefined || value === null) return "auto";
  const normalized = String(value).trim().toLowerCase();
  if (!normalized || normalized === "auto") return "auto";
  if (normalized === "on") return "on";
  if (normalized === "off") return "off";
  throw new Error(`${context} styleContract mode '${value}' is not recognized; expected auto, on, or off.`);
}

// Precedence: lane-local setting > fleet mode > role default.
// Role default: ON for read-only (report-class) lanes — the population the
// style-lab-w0 experiment measured — OFF for writable executor/safety lanes
// until a powered L2 pass extends the evidence.
export function resolveLaneStyleContract(input: {
  laneRole?: string;
  fleetCategory?: string;
  metadata?: Record<string, unknown>;
  laneSetting?: LaneStyleContractSetting;
  fleetMode?: FleetStyleContractMode;
}): ResolvedStyleContract | undefined {
  const laneSetting = input.laneSetting ?? "auto";
  if (laneSetting === "off") return undefined;
  if (laneSetting !== "auto") {
    return { id: laneSetting, text: CONTRACT_TEXTS[laneSetting] };
  }

  const fleetMode = input.fleetMode ?? "auto";
  if (fleetMode === "off") return undefined;
  if (fleetMode === "on") {
    return { id: "terse-v1", text: CONTRACT_TEXTS["terse-v1"] };
  }

  const policy = resolveFleetLanePolicy({
    laneRole: input.laneRole,
    fleetCategory: input.fleetCategory,
    metadata: input.metadata
  });
  return policy.fleet?.readOnly
    ? { id: "terse-v1", text: CONTRACT_TEXTS["terse-v1"] }
    : undefined;
}
