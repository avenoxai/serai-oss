import type { HubStoreHydrationFacetName } from "../store/hydration.js";
import type { HubDataset } from "../types.js";
import type { HubTuning } from "../tuning/types.js";
import { activeWorkspaceTuningOverride } from "../tuning/overrides.js";
import { applyTuningOverrides } from "../tuning/validate.js";
import { DEFAULT_TUNING } from "../tuning/defaults.js";

/** One read declaration for every host; it grants no authority and contains no store state. */
export const CONTEXT_READ_REQUIREMENTS_VERSION = "serai.context-read-requirements.v1" as const;
export type ContextReadMode = "frame" | "bootstrap" | "preview" | "resource" | "source-load";

const unique = (...sections: readonly HubStoreHydrationFacetName[]): HubStoreHydrationFacetName[] => [...new Set(sections)];

const FRAME_SECTIONS = [
  "kernel", "documents", "retrieval", "memory", "skills", "skillUsage", "worklog", "goals",
  "handoffs", "approvals", "receipts", "policy", "resourceAudience", "capabilities", "workspace",
  "execution", "host", "tuning"
] as const satisfies readonly HubStoreHydrationFacetName[];

// These sections supply scope, audience, approval, policy or active enforcement decisions.
// Optional context can be absent; a context read cannot claim those decisions from absent state.
const AUTHORITY_SECTIONS = new Set<HubStoreHydrationFacetName>([
  "kernel", "resourceAudience", "approvals", "policy", "capabilities", "workspace", "host", "tuning"
]);

const SECTION_DEPENDENCIES = {
  contractBody: ["workspace", "capabilities", "policy", "host"],
  tools: ["capabilities"],
  versionLedger: ["versionLedger"],
  receipts: ["receipts"],
  checkpoints: ["versionLedger"],
  agentDirectory: ["kernel"],
  mcpConnections: ["capabilities"],
  skillForgeClusters: ["skills"],
  skillImprovements: ["skills"],
  goals: ["goals"],
  documents: ["documents"],
  memories: ["memory"],
  facts: ["memory"],
  skills: ["skills"]
} as const satisfies Record<string, readonly HubStoreHydrationFacetName[]>;

export interface ContextReadRequirements {
  version: typeof CONTEXT_READ_REQUIREMENTS_VERSION;
  mode: ContextReadMode;
  sections: HubStoreHydrationFacetName[];
  requiredSections: HubStoreHydrationFacetName[];
  optionalSections: HubStoreHydrationFacetName[];
  /** Optional context shares this existing operation budget; authority still must succeed. */
  hydrationBudgetMs: number;
}

function includeSections(include: unknown): HubStoreHydrationFacetName[] | undefined {
  const occurrences = Array.isArray(include) ? include : [include];
  const names = occurrences.filter((value): value is string => typeof value === "string")
    .flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
  if (names.length === 0) return undefined;
  return unique(...names.flatMap(name => Object.hasOwn(SECTION_DEPENDENCIES, name)
    ? SECTION_DEPENDENCIES[name as keyof typeof SECTION_DEPENDENCIES] : []));
}

export function resolveContextReadRequirements(input: {
  mode?: Exclude<ContextReadMode, "source-load">;
  include?: unknown;
  /** A section rel already validated by the surface's canonical resource URI parser. */
  rel?: string;
} = {}): ContextReadRequirements {
  const mode = input.mode ?? "frame";
  let sections: HubStoreHydrationFacetName[];
  if (mode === "bootstrap") {
    // Boot compiles no prior retrieval receipts or policy-decision history.
    sections = FRAME_SECTIONS.filter(section => section !== "retrieval" && section !== "policy");
  } else if (mode === "preview") {
    const included = includeSections(input.include);
    sections = included === undefined
      ? unique("kernel", "documents", "retrieval", "memory", "skills", "goals", "resourceAudience", "tuning", "workspace", "host", "capabilities")
      : unique("kernel", "retrieval", "resourceAudience", "tuning", "workspace", "host", "capabilities", ...included);
  } else if (mode === "resource") {
    const rel = input.rel?.startsWith("skill/") ? "skills" : input.rel;
    if (!rel || !Object.hasOwn(SECTION_DEPENDENCIES, rel)) {
      throw new Error("Context resource read requires a supported section rel.");
    }
    // A resource is rebuilt over fresh caller authority, then only its requested data section.
    // This is deliberately not a full-frame/current-contract freshness claim.
    sections = unique("kernel", "workspace", "policy", "resourceAudience", "host", "tuning",
      ...SECTION_DEPENDENCIES[rel as keyof typeof SECTION_DEPENDENCIES]);
  } else {
    sections = [...FRAME_SECTIONS];
  }
  const requiredSections = sections.filter(section => AUTHORITY_SECTIONS.has(section));
  return {
    version: CONTEXT_READ_REQUIREMENTS_VERSION,
    mode,
    sections,
    requiredSections,
    optionalSections: sections.filter(section => !requiredSections.includes(section)),
    hydrationBudgetMs: mode === "bootstrap" ? 4_000 : 8_000
  };
}

/** Event metadata is caller-controlled; only the trusted host operation selects bootstrap. */
export function resolveContextReadRequirementsForInput(
  _input: { lifecycle?: string; eventName?: string },
  operation: "frame" | "session-start" = "frame"
): ContextReadRequirements {
  return resolveContextReadRequirements({ mode: operation === "session-start" ? "bootstrap" : "frame" });
}

/** Artifact continuation needs current membership and its execution-control artifact rows. */
export function resolveSourceLoadReadRequirements(
  kinds: unknown = undefined,
  existingSections: readonly HubStoreHydrationFacetName[] = []
): ContextReadRequirements {
  const requested = (Array.isArray(kinds) ? kinds : [kinds])
    .filter((kind): kind is string => typeof kind === "string")
    .flatMap(kind => kind.split(",")).map(kind => kind.trim()).filter(Boolean);
  const artifactOnly = requested.length > 0 && requested.every(kind => kind === "compaction-artifact");
  const includesArtifact = requested.length === 0 || requested.includes("compaction-artifact");
  const sections = unique("kernel", ...(artifactOnly ? [] : existingSections), ...(includesArtifact ? ["executionControl" as const] : []));
  const requiredSections = unique("kernel", ...(includesArtifact ? ["executionControl" as const] : []));
  return { version: CONTEXT_READ_REQUIREMENTS_VERSION, mode: "source-load", sections, requiredSections,
    optionalSections: sections.filter(section => !requiredSections.includes(section)), hydrationBudgetMs: 8_000 };
}

export function contextReadRequirementsForCliCommand(
  command: string,
  input: { eventName?: string; lifecycle?: string; verbose?: boolean; include?: unknown; resourceKind?: unknown; contextSnapshotId?: unknown } = {}
): ContextReadRequirements | undefined {
  if (command === "load") return resolveSourceLoadReadRequirements(input.resourceKind, ["kernel", "documents", "handoffs", "receipts", "resourceAudience"]);
  if (["session-start", "start", "hook-start"].includes(command) || input.eventName === "SessionStart") {
    return resolveContextReadRequirements({ mode: "bootstrap" });
  }
  if (command === "context" && input.verbose !== true) {
    return resolveContextReadRequirements({ mode: "preview", include: input.include });
  }
  if (command === "hook-postcompact" || input.eventName === "PostCompact") {
    return resolveContextReadRequirements();
  }
  // CLI recipes are resolved after authenticated dispatch. A follow-up must prepare enough
  // state for the original lifecycle, which may require more history than this call's default.
  if (command === "context-frame" && typeof input.contextSnapshotId === "string" && input.contextSnapshotId.trim()) {
    return resolveContextReadRequirements();
  }
  if (command === "context" || command === "context-frame") return resolveContextReadRequirements();
  return undefined;
}

/** Initial MCP wrapper reads identity once; the context compiler owns the remaining read. */
export function contextReadPreflightOptions() {
  return {
    sections: ["kernel"] as HubStoreHydrationFacetName[],
    requiredSections: ["kernel"] as HubStoreHydrationFacetName[],
    degradeOnError: true as const,
    forceFresh: true as const
  };
}

export function contextReadHydrationOptions(requirements: ContextReadRequirements) {
  return {
    sections: [...requirements.sections],
    requiredSections: [...requirements.requiredSections],
    degradeOnError: true as const,
    forceFresh: true as const,
    hydrationBudgetMs: requirements.hydrationBudgetMs,
    contextReadRequirements: requirements
  };
}

/** Resolve only the authority already covered by a successful context read, without rereading. */
export function resolveContextReadTuning(dataset: HubDataset, workspaceId: string): HubTuning {
  const resolvedWorkspaceId = dataset.workspaces.find(row => row.id === workspaceId || row.slug === workspaceId)?.id ?? workspaceId;
  try {
    const active = activeWorkspaceTuningOverride(dataset.workspaceTuningOverrides, resolvedWorkspaceId);
    return active ? applyTuningOverrides(DEFAULT_TUNING, active.values, active.revision) : DEFAULT_TUNING;
  } catch {
    // A stored override that this build cannot validate is unavailable authority; the ordinary
    // tool deadline resolver's default-after-error fallback cannot establish a context identity.
    throw new ContextReadRequirementError("authority-degraded", ["tuning"]);
  }
}

/** The selected state, required authority and live read cannot drift from the declaration. */
export function assertContextReadHydrationPlan(
  requirements: ContextReadRequirements,
  actual: { sections?: readonly HubStoreHydrationFacetName[]; requiredSections?: readonly HubStoreHydrationFacetName[]; forceFresh?: boolean }
): void {
  if (actual.forceFresh !== true || !actual.sections?.length || requirements.sections.some(section => !actual.sections!.includes(section)) ||
      actual.sections.some(section => !requirements.sections.includes(section)) ||
      requirements.requiredSections.some(section => !actual.requiredSections?.includes(section))) {
    throw new ContextReadRequirementError("read-plan-mismatch", requirements.requiredSections);
  }
}

export class ContextReadRequirementError extends Error {
  readonly code = "context_read_requirements_unavailable";
  readonly reason: "read-plan-mismatch" | "authority-unobserved" | "authority-degraded" | "authority-windowed" | "scope-mismatch";
  readonly sections: readonly HubStoreHydrationFacetName[];

  constructor(reason: ContextReadRequirementError["reason"], sections: readonly HubStoreHydrationFacetName[]) {
    super(`Context read refused: ${reason} (${[...new Set(sections)].sort().join(", ")}).`);
    this.name = "ContextReadRequirementError";
    this.reason = reason;
    this.sections = [...new Set(sections)];
  }
}
