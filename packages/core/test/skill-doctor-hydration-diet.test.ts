import { describe, expect, it } from "vitest";

import {
  hydrationSectionsForCliCommand,
  refreshSectionsForSupabaseTable,
  renderSkillCloseoutFactsReport,
  resolveSessionCloseoutEligibility,
  type HubStoreHydrationFacetName,
  type SessionSkillCloseoutDataset
} from "../src/index.js";

/**
 * The doctor diet is not decoration: `renderSkillCloseoutFactsReport` prints ABSOLUTE counts with no
 * "partial"/"unknown" register, so any work-evidence table the diet fails to hydrate turns
 * `governed work followed N×` into a false claim on a live (Supabase) store rather than an honest
 * degradation. These tests derive the diet from the section map — never from a literal list — so a
 * future edit to `CLI_COMMAND_SECTIONS` that drops a source fails here instead of on the hub.
 */

const DOCTOR_LABELS = ["skill-doctor", "skill:doctor"] as const;

/** The three tables `resolveSessionCloseoutEligibility` reads, and where they land in the dataset. */
const WORK_EVIDENCE_TABLES = {
  hook_events: "hookEvents",
  tool_call_receipts: "receipts",
  skill_forge_observations: "skillForgeObservations"
} as const;

const WS = "ws_diet";
const PROJECT = "proj_diet";
const ACTOR = "agent_diet";
const SESSION = "session_diet";
const SLUG = "serai-agent-bootstrap";

function dietFor(label: string): HubStoreHydrationFacetName[] {
  const diet = hydrationSectionsForCliCommand(label);
  // `undefined` means "hydrate every facet" — a bounded read verb must never resolve to that.
  expect(Array.isArray(diet), `${label} must resolve to a bounded facet diet`).toBe(true);
  return [...(diet ?? [])];
}

/** True when `diet` refreshes `table` — i.e. it carries at least one facet that table maps onto. */
function dietHydratesTable(diet: readonly string[], table: string): boolean {
  return refreshSectionsForSupabaseTable(table).some((section) => diet.includes(section));
}

function fullDataset(): SessionSkillCloseoutDataset {
  return {
    hookEvents: [{
      id: "hook_diet_load",
      workspaceId: WS,
      projectId: PROJECT,
      scope: "project",
      actorId: ACTOR,
      surface: "codex",
      sessionId: SESSION,
      eventName: "SessionStart",
      decision: "record",
      reason: "fixture",
      createdAt: "2026-09-12T03:00:00.000Z",
      metadata: { loadedSkillNames: [SLUG] }
    }],
    skillForgeObservations: [],
    receipts: [{
      id: "00000000-0000-4000-8000-0000000000d1",
      workspaceId: WS,
      projectId: PROJECT,
      actorId: ACTOR,
      sessionId: SESSION,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      startedAt: "2026-09-12T03:05:00.000Z",
      completedAt: "2026-09-12T03:05:00.000Z",
      inputHash: "hash_in",
      outputHash: "hash_out",
      requestHash: "hash_req",
      receiptHash: "hash_receipt"
    }]
  } as unknown as SessionSkillCloseoutDataset;
}

/**
 * The dataset a store on `diet` would actually produce: a facet the diet omits leaves its table
 * un-refreshed, so the corresponding dataset slice arrives empty.
 */
function projectToDiet(
  dataset: SessionSkillCloseoutDataset,
  diet: readonly string[]
): SessionSkillCloseoutDataset {
  const projected = { ...dataset } as Record<string, unknown>;
  for (const [table, datasetKey] of Object.entries(WORK_EVIDENCE_TABLES)) {
    if (!dietHydratesTable(diet, table)) projected[datasetKey] = [];
  }
  return projected as unknown as SessionSkillCloseoutDataset;
}

function factsOn(dataset: SessionSkillCloseoutDataset) {
  return resolveSessionCloseoutEligibility({
    dataset,
    scope: {
      workspaceId: WS,
      projectId: PROJECT,
      sessionId: SESSION,
      actorId: ACTOR,
      surface: "codex"
    },
    genuineSessionEnd: false
  }).facts;
}

describe("hub skill doctor hydration diet", () => {
  it.each([...DOCTOR_LABELS])("%s resolves to a bounded diet that includes kernel", (label) => {
    const diet = dietFor(label);
    expect(diet.length).toBeGreaterThan(0);
    expect(diet).toContain("kernel");
  });

  it("gives both spellings the identical diet", () => {
    // `hub skill doctor` mints the `skill:doctor` variant and delegates to `skill-doctor`; two
    // diets means the same command answers differently depending on how it was typed.
    expect(dietFor("skill:doctor")).toEqual(dietFor("skill-doctor"));
  });

  it.each([...DOCTOR_LABELS])("%s hydrates every table the closeout join reads", (label) => {
    const diet = dietFor(label);
    for (const table of Object.keys(WORK_EVIDENCE_TABLES)) {
      expect(dietHydratesTable(diet, table), `${label} omits ${table}`).toBe(true);
    }
  });

  it.each([...DOCTOR_LABELS])("%s sees a governed receipt as the work that followed the load", (label) => {
    const facts = factsOn(projectToDiet(fullDataset(), dietFor(label)));

    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ slug: SLUG, source: "observed", loadedCount: 1, workAfterLoadCount: 1 });
    expect(renderSkillCloseoutFactsReport(facts)).toEqual([
      `${SLUG}: loaded 1× · governed work followed 1× · contradicted 0×`
    ]);
  });

  it("reports zero governed work once receipts are dropped from the diet — the exact false claim this diet prevents", () => {
    const withoutReceipts = dietFor("skill-doctor")
      .filter((section) => !refreshSectionsForSupabaseTable("tool_call_receipts").includes(section));
    const facts = factsOn(projectToDiet(fullDataset(), withoutReceipts));

    expect(facts[0]).toMatchObject({ slug: SLUG, workAfterLoadCount: 0 });
    expect(renderSkillCloseoutFactsReport(facts)[0]).toContain("governed work followed 0×");
  });

  it("loses the session entirely once hook events are dropped from the diet", () => {
    const withoutHost = dietFor("skill-doctor")
      .filter((section) => !refreshSectionsForSupabaseTable("hook_events").includes(section));
    // No load boundary at all: the honest answer is "none loaded", not a count.
    expect(factsOn(projectToDiet(fullDataset(), withoutHost))).toEqual([]);
  });
});
