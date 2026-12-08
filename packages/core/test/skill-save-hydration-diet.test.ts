import { describe, expect, it } from "vitest";

import {
  createDemoDataset,
  hydrationSectionsForCliCommand,
  isSkillLoadableByActor,
  refreshSectionsForSupabaseTable,
  resolveSkillActivationPolicy,
  type HubDataset,
  type HubStoreHydrationFacetName,
  type ResourceMarking
} from "../src/index.js";
import { createSkillServeBoundaryCheckpoint } from "../src/skill-attribution.js";
import { SKILL_HINT_DELIVERY_SCHEMA_VERSION } from "../src/skill-hint-delivery.js";
import type { HookEventRecord } from "../src/types.js";

/**
 * SKR-35. A hydration diet is not a performance knob on the write verbs: a facet the diet omits
 * arrives as an EMPTY dataset slice, and every consumer below reads absence as a fact rather than
 * as "unknown". So these tests derive each diet from the section map — never from a literal list —
 * and then prove the consequence on the real primitive, so a future edit that drops a facet fails
 * here instead of silently changing an answer on live Supabase.
 */

const WS = "ws_demo";
const PROJECT = "proj_serai";
const ACTOR = "agent_codex";
const SESSION = "session_skill_save_diet";

/** The two labels that reach `addAgentSkill` — `hub skill save` and the body-less proposal. */
const BODY_WRITE_LABELS = ["skill:save", "add-skill"] as const;

/** Physical table → the dataset slice it hydrates, for the facets these diets decide. */
const TABLE_TO_DATASET_KEY = {
  agent_harness_profiles: "harnessProfiles",
  hook_events: "hookEvents",
  resource_scope_bindings: "resourceMarkings",
  resource_share_grants: "resourceShareGrants",
  skill_candidates: "skills"
} as const;

function dietFor(label: string): HubStoreHydrationFacetName[] {
  const diet = hydrationSectionsForCliCommand(label);
  // `undefined` means "hydrate every facet"; a CLI-side fallback then substitutes the PARENT verb's
  // diet, which is exactly how `skill:save` inherited `skill`'s host-less/audience-less forge diet.
  expect(Array.isArray(diet), `${label} must resolve to its own bounded facet diet`).toBe(true);
  return [...(diet ?? [])];
}

/** True when `diet` refreshes `table` — i.e. it carries at least one facet that table maps onto. */
function dietHydratesTable(diet: readonly string[], table: string): boolean {
  return refreshSectionsForSupabaseTable(table).some((section) => diet.includes(section));
}

/** The diet with every facet `table` maps onto removed — the "what if this facet is dropped" case. */
function dietWithout(diet: readonly HubStoreHydrationFacetName[], table: string): HubStoreHydrationFacetName[] {
  const dropped = refreshSectionsForSupabaseTable(table);
  return diet.filter((section) => !dropped.includes(section));
}

/**
 * The dataset a store on `diet` would actually produce: a facet the diet omits leaves its table
 * un-refreshed, so the corresponding dataset slice arrives empty.
 */
function projectToDiet(dataset: HubDataset, diet: readonly string[]): HubDataset {
  const projected = { ...dataset } as unknown as Record<string, unknown>;
  for (const [table, datasetKey] of Object.entries(TABLE_TO_DATASET_KEY)) {
    if (!dietHydratesTable(diet, table)) projected[datasetKey] = [];
  }
  return projected as unknown as HubDataset;
}

function autonomousProfileDataset(): HubDataset {
  const dataset = createDemoDataset();
  const profile = dataset.harnessProfiles.find((candidate) => candidate.scope === "project");
  if (!profile) throw new Error("fixture harness profile is missing");
  profile.rules = { ...profile.rules, skillActivationMode: "autonomous" };
  return dataset;
}

describe("skill body-write hydration diet", () => {
  it.each([...BODY_WRITE_LABELS])("%s resolves to its own bounded diet", (label) => {
    const diet = dietFor(label);

    expect(diet.length).toBeGreaterThan(0);
    expect(diet).toContain("kernel");
  });

  it("gives both body-write labels the identical diet", () => {
    // They share `addAgentSkill`; two diets means the same write answers differently depending on
    // which verb typed it.
    expect(dietFor("skill:save")).toEqual(dietFor("add-skill"));
  });

  it.each([...BODY_WRITE_LABELS])("%s still hydrates everything the forge diet carried", (label) => {
    // Widening must be additive: `add-skill` used to read the forge diet, and its dedup/observation
    // reads are unchanged.
    for (const section of dietFor("skill-forge")) {
      expect(dietFor(label), `${label} dropped ${section}`).toContain(section);
    }
  });

  it.each([...BODY_WRITE_LABELS])("%s hydrates the activation-policy and audience tables it decides on", (label) => {
    const diet = dietFor(label);
    for (const table of ["skill_candidates", "agent_harness_profiles", "resource_scope_bindings", "resource_share_grants"]) {
      expect(dietHydratesTable(diet, table), `${label} omits ${table}`).toBe(true);
    }
  });

  it("resolves the harness profile's activation mode on the save diet", () => {
    const policy = resolveSkillActivationPolicy(
      projectToDiet(autonomousProfileDataset(), dietFor("skill:save")),
      { workspaceId: WS, projectId: PROJECT, actorId: ACTOR }
    );

    expect(policy).toMatchObject({ mode: "autonomous", source: "harness-profile", harnessProfileId: "harness_project_agents" });
  });

  it("falls back to the staged default once agent_harness_profiles is dropped — the exact silent flip this diet prevents", () => {
    const withoutHost = dietWithout(dietFor("skill:save"), "agent_harness_profiles");
    const policy = resolveSkillActivationPolicy(
      projectToDiet(autonomousProfileDataset(), withoutHost),
      { workspaceId: WS, projectId: PROJECT, actorId: ACTOR }
    );

    // Same workspace, same configuration, opposite answer: the authored body stages as a candidate.
    expect(policy).toMatchObject({ mode: "manual-review", source: "default" });
  });
});

describe("skill-use hydration diet", () => {
  const SKILL_ID = "skill_serai_agent_bootstrap";

  function hintEventDataset(): HubDataset {
    const dataset = createDemoDataset();
    dataset.skillAttributionEvents = [];
    const skill = dataset.skills.find((candidate) => candidate.id === SKILL_ID);
    if (!skill) throw new Error("fixture skill is missing");
    const hintEvent: HookEventRecord = {
      id: "hook_skill_use_diet_hint",
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      scope: skill.scope,
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      runId: "run_skill_use_diet",
      eventName: "UserPromptSubmit",
      decision: "allow",
      reason: "Delivered a relevant skill hint.",
      createdAt: "2026-09-12T04:00:00.000Z",
      metadata: {
        skillHints: [{ name: skill.name, skillId: skill.id, score: 0.91, why: "Matched the current task lens." }],
        skillHintDelivery: {
          schemaVersion: SKILL_HINT_DELIVERY_SCHEMA_VERSION,
          selectedSkillIds: [skill.id],
          deliveredSkillIds: [skill.id],
          droppedSkillIds: [],
          channels: { "hook-additional-context": { deliveredSkillIds: [skill.id], droppedSkillIds: [] } }
        }
      }
    };
    dataset.hookEvents.push(hintEvent);
    return dataset;
  }

  function checkpointOn(diet: readonly HubStoreHydrationFacetName[]) {
    const dataset = hintEventDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === SKILL_ID);
    if (!skill) throw new Error("fixture skill is missing");
    return createSkillServeBoundaryCheckpoint({
      dataset: projectToDiet(dataset, diet),
      skill,
      actorId: ACTOR,
      servingProjectId: skill.projectId,
      sourceKind: "hub_use_skill",
      servePath: "skill-use",
      sessionId: SESSION,
      occurredAt: "2026-09-12T04:01:00.000Z"
    });
  }

  it("resolves to a bounded diet that hydrates hook_events", () => {
    const diet = dietFor("skill-use");

    expect(diet).toContain("kernel");
    expect(dietHydratesTable(diet, "hook_events"), "skill-use omits hook_events").toBe(true);
  });

  it("keeps the audience facet the read gate needs", () => {
    expect(dietHydratesTable(dietFor("skill-use"), "resource_scope_bindings")).toBe(true);
  });

  it("joins the served body back to the hint that offered it", () => {
    expect(checkpointOn(dietFor("skill-use"))?.metadata).toMatchObject({
      hintSelected: true,
      hintDelivered: true,
      hintEventId: "hook_skill_use_diet_hint",
      selectionScore: 0.91,
      channel: "hook-additional-context"
    });
  });

  it("reports no hint at all once hook_events is dropped — the silent zero this diet prevents", () => {
    const checkpoint = checkpointOn(dietWithout(dietFor("skill-use"), "hook_events"));

    // The load row is still minted (body delivery happened), but every hint field is gone, so the
    // hint→load adoption join reads it as a load no hint preceded.
    expect(checkpoint?.eventKind).toBe("load");
    expect(checkpoint?.metadata).not.toHaveProperty("hintSelected");
    expect(checkpoint?.metadata).not.toHaveProperty("hintEventId");
  });
});

describe("skill:rate hydration diet", () => {
  it("is unchanged by the body-write widening", () => {
    // Regression pin: `skill:rate` already carried its own host+audience diet for the session
    // default and the load-boundary read. The literal is the point — this test fails if the
    // body-write edit moved it.
    expect(hydrationSectionsForCliCommand("skill:rate")).toEqual([
      "kernel",
      "skills",
      "skillUsage",
      "host",
      "resourceAudience",
      "receipts"
    ]);
  });

  it.each(["hook_events", "skill_candidates", "skill_outcome_events"])("still hydrates %s", (table) => {
    expect(dietHydratesTable(dietFor("skill:rate"), table)).toBe(true);
  });
});

describe("bare `skill` verb hydration diet", () => {
  // SKR-46. `hub skill <slug>` is the LOAD entry point: the handler resolves an exact hub row and
  // then delegates to `skill-use` / `skill-get` / `skill-find` (apps/cli/src/handlers/skills.ts
  // `case "skill"`). The diet is chosen ONCE, by the entry label, so the parent verb has to carry
  // every facet its delegates' read gate depends on — all three of them declare `resourceAudience`.
  const SKILL_ID = "skill_serai_agent_bootstrap";
  /** A seat whose agent is a workspace `viewer` — no privileged fallback into a seat-private row. */
  const OTHER_SEAT_ACTOR = "agent_readonly";

  function seatPrivateSkillDataset(): HubDataset {
    const dataset = createDemoDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === SKILL_ID);
    if (!skill) throw new Error("fixture skill is missing");
    const marking: ResourceMarking = {
      id: "marking_skill_bare_verb_diet",
      workspaceId: skill.workspaceId,
      resourceKind: "skill",
      resourceId: skill.id,
      audience: "seat-private",
      seatOwnerId: "user_avenox",
      projectId: skill.projectId,
      createdBy: "user_avenox",
      createdAt: "2026-09-12T04:00:00.000Z",
      updatedAt: "2026-09-12T04:00:00.000Z"
    };
    dataset.resourceMarkings.push(marking);
    return dataset;
  }

  function loadableOn(diet: readonly HubStoreHydrationFacetName[]): boolean {
    const dataset = seatPrivateSkillDataset();
    const skill = dataset.skills.find((candidate) => candidate.id === SKILL_ID);
    if (!skill) throw new Error("fixture skill is missing");
    return isSkillLoadableByActor({
      dataset: projectToDiet(dataset, diet),
      workspaceId: skill.workspaceId,
      projectId: skill.projectId,
      actorId: OTHER_SEAT_ACTOR,
      skill
    });
  }

  it("resolves to its own bounded diet", () => {
    const diet = dietFor("skill");

    expect(diet.length).toBeGreaterThan(0);
    expect(diet).toContain("kernel");
  });

  it("hydrates the audience tables its load gate reads", () => {
    const diet = dietFor("skill");

    for (const table of ["resource_scope_bindings", "resource_share_grants"]) {
      expect(dietHydratesTable(diet, table), `skill omits ${table}`).toBe(true);
    }
  });

  it("carries EVERY facet the verbs it delegates to declare", () => {
    // Round 2 / MAJOR-3. The entry label picks the diet; the delegates never get a second
    // hydration pass, so the bare verb's diet must be a SUPERSET of each delegate's — not merely
    // a superset of the one facet this row set out to add. The earlier version of this test
    // filtered the delegate diets down to `resourceAudience`, which made it blind to `host`:
    // `skill-use` mints the serve-boundary checkpoint, whose `serveHintTelemetry` joins the load
    // row back to the `hook_events` row that OFFERED the skill, and without that facet every load
    // through the front door records a silent zero for hint→load adoption.
    const diet = dietFor("skill");
    for (const delegate of ["skill-use", "skill-get", "skill-find"]) {
      for (const section of dietFor(delegate)) {
        expect(diet, `skill cannot serve ${delegate} without ${section}`).toContain(section);
      }
    }
  });

  it("hydrates the hook-event table the delegated load telemetry reads", () => {
    // The facet name is an implementation detail; the TABLE is the contract. `hook_events` is what
    // `serveHintTelemetry` joins against.
    expect(dietHydratesTable(dietFor("skill"), "hook_events"), "skill omits hook_events").toBe(true);
  });

  it("still hydrates everything the forge diet carried", () => {
    // Widening must be additive: the verb also prints the forge-backed sub-verb index.
    for (const section of dietFor("skill-forge")) {
      expect(dietFor("skill"), `skill dropped ${section}`).toContain(section);
    }
  });

  it("refuses another seat's seat-private body on the bare verb's diet", () => {
    expect(loadableOn(dietFor("skill"))).toBe(false);
  });

  it("degrades OPEN once resource_scope_bindings is dropped — the silent leak this diet prevents", () => {
    // Without the markings table `resolveResourceMarking` synthesises a legacy marking from the
    // row's own scope, so a seat-private skill reads as project-shared and the load is allowed.
    const withoutAudience = dietWithout(dietFor("skill"), "resource_scope_bindings");

    expect(loadableOn(withoutAudience)).toBe(true);
  });
});
