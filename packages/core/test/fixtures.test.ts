import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { buildLedgerSeed } from "../src/fixtures/ledger-seed.js";
import { HOOK_EVENT_NAMES } from "../src/types.js";
import type { HubDataset, MemberStatus, ResourceScope } from "../src/types.js";

// -----------------------------------------------------------------------------------
// Sanity helpers
// -----------------------------------------------------------------------------------
function makeId<T extends { id: string }>(items: readonly T[]): Set<string> {
  return new Set(items.map((item) => item.id));
}

const VALID_MEMBER_STATUSES: ReadonlySet<MemberStatus> = new Set(["invited", "active", "disabled"]);
const VALID_HOOK_EVENT_NAMES = new Set(HOOK_EVENT_NAMES);
const ALLOWED_SCOPES: ReadonlySet<ResourceScope> = new Set(["global", "project"]);
const KEY_STATUSES = new Set(["active", "rotating", "revoked", "disabled"]);
const EMPTY_COLLECTION_KEYS = [
  "ownerApiKeys",
  "actorScopeIntentStates",
  "documents",
  "documentRevisions",
  "documentChunks",
  "documentIndexJobs",
  "recipeRunPlans",
  "agentTemplates",
  "agentTemplateVersions",
  "agentTemplateInstalls",
  "workflowSchedules",
  "workflowTasks",
  "delegationRecords",
  "delegationMessages",
  "compactionArtifacts",
  "acpSessions",
  "acpCapabilitySnapshots",
  "toolTrustPresets",
  "goalProfiles",
  "goalResourceLinks",
  "datasets",
  "datasetIngests",
  "datasetRows",
  "operations",
  "operationDatasetLinks",
  "operationCycles",
  "skillSyncStates",
  "skillTombstones",
  "skillImprovements",
  "skillForgeFeedback",
  "skillAttributionEvents",
  "forgeActionEvents",
  "worklogEntries",
  "contextExposures",
  "benchLatencySpans",
  "coachSuppressions",
  "scratchpadNotes",
  "workspaceSetupSteps",
  "toolEnrichmentFeedback",
  "policyDecisionEvents",
  "retrievalReceipts",
  "retrievalUsage",
  "encryptedPayloads",
  "handoffs",
  "ownerElevationGrants",
  "triggerRegistrations",
  "inboundEvents",
  "workflowLiveItems",
  "warRoomEvents",
  "workspaceTuningOverrides",
  "toolInvocationOutbox",
  "resourceCrews",
  "resourceCrewMembers",
  "resourceMarkingHorizons",
  "resourceShareGrants",
  "resourcePromotions",
  "resourceContributors"
] as const satisfies readonly (keyof HubDataset)[];

// -----------------------------------------------------------------------------------
// freshness
// -----------------------------------------------------------------------------------
describe("createDemoDataset — freshness", () => {
  it("keeps the full HubDataset collection surface", () => {
    // 100 = the current collection surface, including worklogEntries + Operations Layer v1
    // (datasets, datasetIngests, datasetRows, operations, operationDatasetLinks, operationCycles),
    // + skillAttributionEvents from the verified attribution ledger migration
    // + forgeActionEvents from the canonical Forge action ledger migration (20260823210300)
    // + metricSnapshots from the measurement spine migration (20260710000200)
    // + benchLatencySpans from the default-on latency tap collector
    // + agentHeartbeats for bounded latest-presence state
    // + contextExposures for context-v4 offer/render/outcome evidence
    // + joinInvitations for the join-my-hub invitation object
    // + policyBundles/policyRules for the hydrated authored-policy authority (routing-w1).
    // + scratchpadNoteOccurrences for the spr-unify-v1 exact-dedupe occurrence ledger (20260720100000)
    // + resourceMarkingHorizons for audience-marking completeness evidence (PRLAND-0923-F10)
    const keys = Object.keys(createDemoDataset());
    expect(new Set(keys).size).toBe(106);
  });

  it("returns fresh arrays for empty fixture collections", () => {
    const a = createDemoDataset();
    const b = createDemoDataset();
    for (const key of EMPTY_COLLECTION_KEYS) {
      expect(a[key]).toEqual([]);
      expect(a[key]).not.toBe(b[key]);
    }
  });

  it("returns a fresh, independent object on every call", () => {
    const a: HubDataset = createDemoDataset();
    const b: HubDataset = createDemoDataset();
    expect(a).not.toBe(b);
    expect(a.workspaces).not.toBe(b.workspaces);
    expect(a.actors).not.toBe(b.actors);
    expect(a.actors[0]).not.toBe(b.actors[0]);
    expect(a.contextSources).not.toBe(b.contextSources);
    expect(a.tools).not.toBe(b.tools);
    expect(a.tools[0]).not.toBe(b.tools[0]);
    expect(a.skills).not.toBe(b.skills);
    expect(a.skillForgeObservations).not.toBe(b.skillForgeObservations);
    expect(a.skillForgeObservations[0]).not.toBe(b.skillForgeObservations[0]);
    expect(a.soulProfiles).not.toBe(b.soulProfiles);
    expect(a.seatProfiles).not.toBe(b.seatProfiles);
  });

  it("returns fresh ledger seed collections on every call", () => {
    const a = buildLedgerSeed("2026-05-17T12:00:00.000Z");
    const b = buildLedgerSeed("2026-05-17T12:00:00.000Z");
    expect(a.receipts).not.toBe(b.receipts);
    expect(a.receipts[0]).not.toBe(b.receipts[0]);
    expect(a.resourceVersions).not.toBe(b.resourceVersions);
    expect(a.resourceVersions[0]).not.toBe(b.resourceVersions[0]);
    expect(a.checkpoints).not.toBe(b.checkpoints);
    expect(a.checkpoints[0]).not.toBe(b.checkpoints[0]);
  });

  it("mutations to one returned dataset do not bleed into the next", () => {
    const a = createDemoDataset();
    a.receipts = [];
    a.harnessProfiles[0]!.enabled = false;
    const b = createDemoDataset();
    expect(b.receipts.length).toBeGreaterThan(0);
    expect(b.harnessProfiles[0]?.enabled).toBe(true);
  });
});

// -----------------------------------------------------------------------------------
// actors → workspaces
// -----------------------------------------------------------------------------------
describe("createDemoDataset — actor/workspace integrity", () => {
  it("every actor belongs to a known workspace", () => {
    const dataset = createDemoDataset();
    const workspaceIds = makeId(dataset.workspaces);
    for (const actor of dataset.actors) {
      expect(workspaceIds.has(actor.workspaceId)).toBe(true);
    }
  });

  it("every actor with a projectId references a project inside the same workspace", () => {
    const dataset = createDemoDataset();
    for (const actor of dataset.actors) {
      if (!actor.projectId) continue;
      const project = dataset.projects.find((p) => p.id === actor.projectId);
      expect(project).toBeDefined();
      expect(project?.workspaceId).toBe(actor.workspaceId);
    }
  });
});

// -----------------------------------------------------------------------------------
// members → workspaces, users, status
// -----------------------------------------------------------------------------------
describe("createDemoDataset — member integrity", () => {
  it("every member references a known workspace", () => {
    const dataset = createDemoDataset();
    const workspaceIds = makeId(dataset.workspaces);
    for (const member of dataset.members) {
      expect(workspaceIds.has(member.workspaceId)).toBe(true);
    }
  });

  it("every member.status is one of 'invited' | 'active' | 'disabled'", () => {
    const dataset = createDemoDataset();
    for (const member of dataset.members) {
      expect(VALID_MEMBER_STATUSES.has(member.status)).toBe(true);
    }
  });

  it("every member references a userId used somewhere else in the dataset (ownership / invitations)", () => {
    // There is no separate users table; we verify member.userId is consistent with the
    // userIds referenced by workspaces.ownerId / projects.ownerId / invitations.
    const dataset = createDemoDataset();
    const knownUserIds = new Set<string>([
      ...dataset.workspaces.map((w) => w.ownerId),
      ...dataset.projects.map((p) => p.ownerId),
      ...dataset.members.flatMap((m) => (m.userId ? [m.userId] : [])),
      ...dataset.members.flatMap((m) => (m.invitedBy ? [m.invitedBy] : []))
    ]);
    for (const member of dataset.members) {
      if (!member.userId) {
        expect(member.status).toBe("invited");
        expect(member.inviteEmail).toBeTruthy();
        continue;
      }
      expect(knownUserIds.has(member.userId)).toBe(true);
    }
  });

  it("member.invitedBy, when present, also resolves to a known user", () => {
    const dataset = createDemoDataset();
    const knownUserIds = new Set<string>([
      ...dataset.workspaces.map((w) => w.ownerId),
      ...dataset.projects.map((p) => p.ownerId),
      ...dataset.members.flatMap((m) => (m.userId ? [m.userId] : []))
    ]);
    for (const member of dataset.members) {
      if (!member.invitedBy) continue;
      expect(knownUserIds.has(member.invitedBy)).toBe(true);
    }
  });
});

describe("createDemoDataset — resource permission integrity", () => {
  it("every resource permission points at a known workspace member user", () => {
    const dataset = createDemoDataset();
    const workspaceIds = makeId(dataset.workspaces);
    const memberUserIds = new Set(dataset.members.flatMap((member) => (member.userId ? [member.userId] : [])));
    for (const permission of dataset.resourcePermissions) {
      expect(workspaceIds.has(permission.workspaceId)).toBe(true);
      expect(memberUserIds.has(permission.userId)).toBe(true);
      expect(memberUserIds.has(permission.grantedBy)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------------
// scope discipline on scoped resources
// -----------------------------------------------------------------------------------
describe("createDemoDataset — scope discipline", () => {
  it("seeds realistic Skill Forge repeated, suppressed, and duplicate fixture paths", () => {
    const dataset = createDemoDataset();
    expect(dataset.skillForgeClusters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "cluster_forge_repeat",
          observationCount: 3,
          sessionCount: 2,
          recommendedAction: "create-cross-actor-skill"
        }),
        expect.objectContaining({
          id: "cluster_forge_duplicate",
          observationCount: 3,
          sessionCount: 2,
          recommendedAction: "update-existing-skill",
          recommendedSkillId: "skill_serai_skill_forge"
        })
      ])
    );
    const clusteredObservationIds = new Set(dataset.skillForgeClusters.flatMap((cluster) => cluster.observationIds));
    const suppressed = dataset.skillForgeObservations.find((observation) => observation.id === "obs_forge_suppressed_single");
    expect(suppressed).toBeDefined();
    expect(clusteredObservationIds.has("obs_forge_suppressed_single")).toBe(false);
  });

  it("every scoped resource has scope in {'global','project'}", () => {
    const dataset = createDemoDataset();
    const collections = [
      ...dataset.mcpConnections,
      ...dataset.integrations,
      ...dataset.contextSources,
      ...dataset.documents,
      ...dataset.documentRevisions,
      ...dataset.documentChunks,
      ...dataset.documentIndexJobs,
      ...dataset.tools,
      ...dataset.memories,
      ...dataset.memoryProviderConnections,
      ...dataset.memoryOffloadCandidates,
      ...dataset.facts,
      ...dataset.skills,
      ...dataset.skillUsage,
      ...dataset.skillForgeObservations,
      ...dataset.skillForgeClusters,
      ...dataset.skillForgeFeedback,
      ...dataset.toolEnrichmentFeedback,
      ...dataset.soulProfiles,
      ...dataset.soulEvents,
      ...dataset.harnessProfiles,
      ...dataset.keyRecords,
      ...dataset.encryptedPayloads,
      ...dataset.resourceVersions,
      ...dataset.checkpoints,
      ...dataset.sessions,
      ...dataset.hookEvents
    ];
    for (const resource of collections) {
      expect(ALLOWED_SCOPES.has(resource.scope)).toBe(true);
    }
  });

  it("global-scope resources do NOT carry a projectId", () => {
    const dataset = createDemoDataset();
    const allScoped = [
      ...dataset.integrations,
      ...dataset.contextSources,
      ...dataset.documents,
      ...dataset.documentRevisions,
      ...dataset.documentChunks,
      ...dataset.documentIndexJobs,
      ...dataset.tools,
      ...dataset.memories,
      ...dataset.memoryProviderConnections,
      ...dataset.memoryOffloadCandidates,
      ...dataset.facts,
      ...dataset.skills,
      ...dataset.soulProfiles,
      ...dataset.soulEvents,
      ...dataset.harnessProfiles,
      ...dataset.keyRecords
    ];
    for (const resource of allScoped) {
      if (resource.scope === "global") {
        expect(resource.projectId).toBeUndefined();
      }
    }
  });

  it("project-scope resources carry a projectId pointing at a known project in the same workspace", () => {
    const dataset = createDemoDataset();
    const projectIds = makeId(dataset.projects);
    const allScoped = [
      ...dataset.integrations,
      ...dataset.contextSources,
      ...dataset.documents,
      ...dataset.documentRevisions,
      ...dataset.documentChunks,
      ...dataset.documentIndexJobs,
      ...dataset.tools,
      ...dataset.memories,
      ...dataset.memoryProviderConnections,
      ...dataset.memoryOffloadCandidates,
      ...dataset.facts,
      ...dataset.skills,
      ...dataset.skillUsage,
      ...dataset.skillForgeObservations,
      ...dataset.skillForgeClusters,
      ...dataset.skillForgeFeedback,
      ...dataset.toolEnrichmentFeedback,
      ...dataset.soulProfiles,
      ...dataset.soulEvents,
      ...dataset.harnessProfiles,
      ...dataset.keyRecords,
      ...dataset.resourceVersions,
      ...dataset.checkpoints,
      ...dataset.sessions
    ];
    for (const resource of allScoped) {
      if (resource.scope !== "project") continue;
      expect(resource.projectId).toBeDefined();
      expect(projectIds.has(resource.projectId as string)).toBe(true);
      // And the project belongs to the same workspace
      const project = dataset.projects.find((p) => p.id === resource.projectId);
      expect(project?.workspaceId).toBe(resource.workspaceId);
    }
  });
});

// -----------------------------------------------------------------------------------
// approvals.toolName → tools[].name
// -----------------------------------------------------------------------------------
describe("createDemoDataset — approval/tool cross-reference", () => {
  it("every approval.toolName resolves to a tool in tools[]", () => {
    const dataset = createDemoDataset();
    const toolNames = new Set(dataset.tools.map((t) => t.name));
    for (const approval of dataset.approvals) {
      expect(toolNames.has(approval.toolName)).toBe(true);
    }
  });

  it("every approval references a workspace that exists", () => {
    const dataset = createDemoDataset();
    const workspaceIds = makeId(dataset.workspaces);
    for (const approval of dataset.approvals) {
      expect(workspaceIds.has(approval.workspaceId)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------------
// checkpoints.versionIds → resourceVersions[].id
// -----------------------------------------------------------------------------------
describe("createDemoDataset — checkpoint / version-ledger integrity", () => {
  it("every checkpoint.versionIds entry references a real resourceVersion id", () => {
    const dataset = createDemoDataset();
    const versionIds = makeId(dataset.resourceVersions);
    for (const checkpoint of dataset.checkpoints) {
      for (const versionId of checkpoint.versionIds) {
        expect(versionIds.has(versionId)).toBe(true);
      }
    }
  });

  it("every checkpoint.resourceKinds is a non-empty subset of the kinds observed in its referenced versions", () => {
    const dataset = createDemoDataset();
    const versionById = new Map(dataset.resourceVersions.map((v) => [v.id, v]));
    for (const checkpoint of dataset.checkpoints) {
      expect(checkpoint.resourceKinds.length).toBeGreaterThan(0);
      const kindsInCheckpoint = new Set(
        checkpoint.versionIds
          .map((id) => versionById.get(id)?.resourceKind)
          .filter((kind): kind is NonNullable<typeof kind> => Boolean(kind))
      );
      for (const kind of checkpoint.resourceKinds) {
        expect(kindsInCheckpoint.has(kind)).toBe(true);
      }
    }
  });

  it("every checkpoint.sourceReceiptIds entry resolves to a real receipt", () => {
    const dataset = createDemoDataset();
    const receiptIds = makeId(dataset.receipts);
    for (const checkpoint of dataset.checkpoints) {
      for (const receiptId of checkpoint.sourceReceiptIds) {
        expect(receiptIds.has(receiptId)).toBe(true);
      }
    }
  });

  it("chains resource version content hashes to their parent version", () => {
    const dataset = createDemoDataset();
    const versionById = new Map(dataset.resourceVersions.map((version) => [version.id, version]));
    for (const version of dataset.resourceVersions) {
      if (!version.parentVersionId) {
        expect(version.previousContentHash).toBeUndefined();
        continue;
      }
      const parent = versionById.get(version.parentVersionId);
      expect(parent).toBeDefined();
      expect(version.previousContentHash).toBe(parent?.contentHash);
    }
  });

  it("chains checkpoint hashes in creation order", () => {
    const dataset = createDemoDataset();
    const checkpoints = [...dataset.checkpoints].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
    for (let i = 0; i < checkpoints.length; i += 1) {
      const checkpoint = checkpoints[i]!;
      const previous = checkpoints[i - 1];
      expect(checkpoint.previousCheckpointHash).toBe(previous?.checkpointHash);
    }
  });
});

// -----------------------------------------------------------------------------------
// keyRecords
// -----------------------------------------------------------------------------------
describe("createDemoDataset — key records", () => {
  it("every key record uses the 'aes-256-gcm' algorithm", () => {
    const dataset = createDemoDataset();
    for (const key of dataset.keyRecords) {
      expect(key.algorithm).toBe("aes-256-gcm");
    }
  });

  it("every key.status is in {'active','rotating','revoked','disabled'}", () => {
    const dataset = createDemoDataset();
    for (const key of dataset.keyRecords) {
      expect(KEY_STATUSES.has(key.status)).toBe(true);
    }
  });

  it("every key version is a positive integer", () => {
    const dataset = createDemoDataset();
    for (const key of dataset.keyRecords) {
      expect(Number.isInteger(key.version)).toBe(true);
      expect(key.version).toBeGreaterThan(0);
    }
  });
});

// -----------------------------------------------------------------------------------
// harnessProfiles
// -----------------------------------------------------------------------------------
describe("createDemoDataset — harness profiles", () => {
  it("every harness profile has a non-empty events array of valid hook event names", () => {
    const dataset = createDemoDataset();
    expect(dataset.harnessProfiles.length).toBeGreaterThan(0);
    for (const profile of dataset.harnessProfiles) {
      expect(Array.isArray(profile.events)).toBe(true);
      expect(profile.events.length).toBeGreaterThan(0);
      for (const event of profile.events) {
        expect(VALID_HOOK_EVENT_NAMES.has(event)).toBe(true);
      }
    }
  });

  it("every harness profile carries the safety-critical rules", () => {
    const dataset = createDemoDataset();
    for (const profile of dataset.harnessProfiles) {
      expect(profile.rules.requireHubForTools).toBe(true);
      expect(profile.rules.requireReceipts).toBe(true);
      expect(profile.rules.blockRawCredentials).toBe(true);
      expect(profile.rules.enforcement).toBe("binding");
    }
  });
});

// -----------------------------------------------------------------------------------
// receipts / hookEvents / sessions sanity
// -----------------------------------------------------------------------------------
describe("createDemoDataset — receipts & hookEvents sanity", () => {
  it("every receipt references its workspace", () => {
    const dataset = createDemoDataset();
    const workspaceIds = makeId(dataset.workspaces);
    for (const receipt of dataset.receipts) {
      expect(workspaceIds.has(receipt.workspaceId)).toBe(true);
    }
  });

  it("every hookEvent eventName is a valid HookEventName", () => {
    const dataset = createDemoDataset();
    for (const event of dataset.hookEvents) {
      expect(VALID_HOOK_EVENT_NAMES.has(event.eventName)).toBe(true);
    }
  });

  it("every session belongs to a known actor and workspace", () => {
    const dataset = createDemoDataset();
    const actorIds = makeId(dataset.actors);
    const workspaceIds = makeId(dataset.workspaces);
    for (const session of dataset.sessions) {
      expect(actorIds.has(session.actorId)).toBe(true);
      expect(workspaceIds.has(session.workspaceId)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------------
// skills
// -----------------------------------------------------------------------------------
describe("createDemoDataset — skill records", () => {
  it("every skill carries the required identification fields", () => {
    const dataset = createDemoDataset();
    expect(dataset.skills.length).toBeGreaterThan(0);
    for (const skill of dataset.skills) {
      expect(typeof skill.id).toBe("string");
      expect(skill.id.length).toBeGreaterThan(0);
      expect(typeof skill.name).toBe("string");
      expect(typeof skill.description).toBe("string");
      expect(typeof skill.triggerReason).toBe("string");
      expect(typeof skill.createdAt).toBe("string");
      expect(typeof skill.updatedAt).toBe("string");
    }
  });

  it("every skillUsage.skillId references a real skill", () => {
    const dataset = createDemoDataset();
    const skillIds = makeId(dataset.skills);
    for (const usage of dataset.skillUsage) {
      expect(skillIds.has(usage.skillId)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------------
// soul profiles
// -----------------------------------------------------------------------------------
describe("createDemoDataset — soul records", () => {
  it("has an active optional Soul profile and at least one evolution event", () => {
    const dataset = createDemoDataset();
    expect(dataset.soulProfiles.map((profile) => profile.id)).toContain("soul_echo");
    expect(dataset.soulEvents.length).toBeGreaterThan(0);
  });

  it("every soul event references a real Soul profile", () => {
    const dataset = createDemoDataset();
    const profileIds = makeId(dataset.soulProfiles);
    for (const event of dataset.soulEvents) {
      expect(profileIds.has(event.profileId)).toBe(true);
    }
  });
});

// -----------------------------------------------------------------------------------
// seat profiles + agent registrations
// -----------------------------------------------------------------------------------
describe("createDemoDataset — crew records", () => {
  it("declares at least one workspace-scoped and one project-scoped seat profile", () => {
    const dataset = createDemoDataset();
    expect(dataset.seatProfiles.some((p) => p.scope === "global")).toBe(true);
    expect(dataset.seatProfiles.some((p) => p.scope === "project")).toBe(true);
  });

  it("every seat profile event references an existing seat profile", () => {
    const dataset = createDemoDataset();
    const profileIds = makeId(dataset.seatProfiles);
    for (const event of dataset.seatProfileEvents) {
      expect(profileIds.has(event.profileId)).toBe(true);
    }
  });

  it("every agent registration references an existing actor and seat profile", () => {
    const dataset = createDemoDataset();
    const actorIds = makeId(dataset.actors);
    const profileIds = makeId(dataset.seatProfiles);
    for (const reg of dataset.agentRegistrations) {
      expect(actorIds.has(reg.actorId)).toBe(true);
      expect(profileIds.has(reg.seatProfileId)).toBe(true);
    }
  });

  it("every seat profile is anchored to an existing workspace member", () => {
    const dataset = createDemoDataset();
    const memberIds = makeId(dataset.members);
    for (const profile of dataset.seatProfiles) {
      expect(memberIds.has(profile.memberId)).toBe(true);
    }
  });

  it("seeds workspace seat templates with unique keys and never the owner role", () => {
    const dataset = createDemoDataset();
    expect(dataset.seatTemplates.length).toBeGreaterThan(0);
    const keys = dataset.seatTemplates.map((template) => template.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const template of dataset.seatTemplates) {
      expect(template.workspaceId).toBe("ws_demo");
      expect(template.source).toBe("workspace");
      expect(template.baseRole).not.toBe("owner");
    }
  });

  it("any member carrying a position references a resolvable seat template", () => {
    const dataset = createDemoDataset();
    const templateKeys = new Set([
      ...dataset.seatTemplates.map((template) => template.key),
      "administrator",
      "contributor",
      "operator",
      "observer"
    ]);
    for (const member of dataset.members) {
      if (member.seatTemplateKey) {
        expect(templateKeys.has(member.seatTemplateKey)).toBe(true);
      }
    }
  });
});
