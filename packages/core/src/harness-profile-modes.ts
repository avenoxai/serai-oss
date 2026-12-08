import { hasGovernancePrivilege, resolveActorAccess } from "./access.js";
import { adoptDormantHarnessProfile, createHarnessProfile, resolveHarnessProfiles } from "./harness.js";
import { createReceipt, sha256 } from "./receipt.js";
import type { AgentHarnessProfile, HubDataset, ResourceVersionRecord, ToolCallReceipt, UUID } from "./types.js";
import { createResourceVersion } from "./versioning.js";

export interface HarnessProfileModeStore {
  snapshot(): HubDataset;
  syncFromDisk?(): void;
  appendHarnessProfile(profile: AgentHarnessProfile): AgentHarnessProfile;
  appendReceipt(receipt: ToolCallReceipt): ToolCallReceipt;
  appendResourceVersion(version: ResourceVersionRecord): ResourceVersionRecord;
}

export type HarnessProfileModeRules = Pick<AgentHarnessProfile["rules"],
  "skillsMode" | "skillActivationMode" | "externalMcpPosture" | "testingStage"
>;

/** Merge an unrelated whole-row update without reviving a stale Jev decision. */
export function mergeLatestHarnessProfileJev(
  store: Pick<HarnessProfileModeStore, "snapshot" | "syncFromDisk">,
  base: AgentHarnessProfile,
  rules: AgentHarnessProfile["rules"]
): AgentHarnessProfile["rules"] {
  store.syncFromDisk?.();
  const latest = store.snapshot().harnessProfiles.find((profile) => profile.id === base.id);
  const jev = latest?.rules.jev;
  const merged = { ...rules };
  if (jev === undefined) delete merged.jev;
  else merged.jev = jev;
  return merged;
}

export function updateHarnessProfileModeOnStore(store: HarnessProfileModeStore, input: {
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  command: "skills-mode" | "skill-activation-mode" | "external-mcp-posture" | "testing-stage";
  rules: Partial<HarnessProfileModeRules>;
  now?: string;
}) {
  const role = resolveActorAccess(store.snapshot(), input.workspaceId, input.actorId).role;
  if (!hasGovernancePrivilege(role)) {
    throw new Error(`Harness-profile mode changes require an owner or admin actor; got ${role ?? "no active role"}.`);
  }

  const snapshot = store.snapshot();
  const existing = resolveHarnessProfiles(snapshot, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    exactScope: true
  });
  // No enabled profile: create one, but on a key a disabled row already holds (the Jev consent
  // flag, a template uninstall) reuse that row's id, or the insert collides with the unique index.
  const bases = existing.length > 0
    ? existing
    : [adoptDormantHarnessProfile(snapshot, createHarnessProfile({ workspaceId: input.workspaceId, projectId: input.projectId }))];
  const now = input.now ?? new Date().toISOString();
  const receipt = store.appendReceipt(createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: `hub_${input.command.replaceAll("-", "_")}`,
    riskLevel: "write",
    status: "executed",
    input: { command: input.command, rules: input.rules, profileIds: bases.map((profile) => profile.id) },
    outputHash: sha256({ command: input.command, rules: input.rules, profileIds: bases.map((profile) => profile.id) })
  }));
  const profiles = bases.map((base) => store.appendHarnessProfile({
    ...base,
    rules: mergeLatestHarnessProfileJev(store, base, { ...base.rules, ...input.rules }),
    updatedAt: now
  }));
  const resourceVersions = profiles.map((profile) => store.appendResourceVersion(createResourceVersion({
    dataset: store.snapshot(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    resourceKind: "harness-profile",
    resourceId: profile.id,
    resourceName: `${profile.surface ?? "all"} harness profile`,
    operation: existing.some((prior) => prior.id === profile.id) ? "update" : "create",
    snapshot: { profile },
    changeSummary: `Applied ${input.command} to the ${profile.surface ?? "all"} harness profile.`,
    sourceReceiptIds: [receipt.id]
  }).version));

  return { profiles, rules: profiles[0]!.rules, receipt, resourceVersions };
}
