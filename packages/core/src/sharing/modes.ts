import type { ResourceAudience, SharingMode } from "../types.js";

export const sharingModeValues = ["private", "crew", "project", "workspace"] as const satisfies readonly SharingMode[];

export const sharingModes = {
  private: "seat-private",
  crew: "seat-crew",
  project: "project-shared",
  workspace: "workspace-shared"
} as const satisfies Record<SharingMode, ResourceAudience>;

export const sharingModeAudiences = sharingModeValues.map((mode) => sharingModes[mode]) as readonly ResourceAudience[];

const audienceModes = Object.fromEntries(
  sharingModeValues.map((mode) => [sharingModes[mode], mode])
) as Record<ResourceAudience, SharingMode>;

export function isSharingMode(value: unknown): value is SharingMode {
  return typeof value === "string" && (sharingModeValues as readonly string[]).includes(value);
}

export function normalizeSharingMode(value: unknown): SharingMode {
  return isSharingMode(value) ? value : "private";
}

export function modeToAudience(mode: SharingMode): ResourceAudience {
  if (!isSharingMode(mode)) {
    throw new Error(`Unknown sharing mode "${String(mode)}". Expected one of: ${sharingModeValues.join(", ")}`);
  }
  return sharingModes[mode];
}

export function audienceToMode(audience: ResourceAudience): SharingMode {
  const mode = audienceModes[audience];
  if (!mode) {
    throw new Error(`Unknown resource audience "${String(audience)}". Expected one of: ${sharingModeAudiences.join(", ")}`);
  }
  return mode;
}
