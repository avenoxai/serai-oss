// PRLAND-0923-F10 round 2, F2 — a refresh that does not read audience markings must not leave an
// absence that reads as proof of "unmarked".
//
// Evidence used to be written only when a refresh selected `resourceAudience`, and "no evidence"
// meant "complete". A cold Supabase store refreshed on a diet without that facet (MCP skills/coach/
// memory tools, CLI sync-skills, coach, hook verbs, the web board, ...) therefore resolved every
// seat-private row to its scope audience. Two changes, both pinned here:
// - a diet that hydrates gated rows (documents, memory, skills) hydrates their markings too, so the
//   owning seat keeps its access and other seats get the real audience;
// - a refresh that reads no markings, on a snapshot that never loaded them, records `unavailable`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assessDocumentLifecycle } from "../src/documents.js";
import { isAudienceReadable, resolveResourceViewer } from "../src/sharing.js";
import { hydrationSectionsForCliCommand } from "../src/store/hydration.js";
import { withResourceAudienceForGatedSections, type SupabaseRefreshSectionName } from "../src/supabase/refresh-config.js";
import type { HubDataset, ShareableResourceKind } from "../src/types.js";
import {
  FRESH_UNMARKED_MEMORY,
  fillerMarkingRows,
  makeStore,
  NOTHING_VISIBLE,
  NOW,
  PRIVATE_IDS,
  PROJECT,
  privateMarkingRows,
  readPathVisibility,
  SEAT_A_ACTOR,
  SEAT_B_ACTOR,
  seedWithSeatAPrivateResources,
  WORKSPACE_OWNER_ACTOR,
  WS,
  type FakeDbOptions
} from "./helpers/audience-marking-fixture.js";
import { SHARED_VAULT_DOCUMENT_ID, VAULT_SOURCE_ID, vaultHealthRows } from "./helpers/vault-health-fixture.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const KIND_OF: Record<keyof typeof PRIVATE_IDS, ShareableResourceKind> = {
  memory: "memory",
  document: "document",
  skill: "skill",
  receipt: "receipt"
};

// Audience decisions for seat A's private rows, taken from the SEED's resource objects: a diet may
// replace the resource collections with whatever the double serves, but the decision under test is
// whether the refreshed snapshot's ACL evidence is complete.
function privateResourceAccess(seed: HubDataset, refreshed: HubDataset, actorId: string): Record<keyof typeof PRIVATE_IDS, boolean> {
  const viewer = resolveResourceViewer(refreshed, WS, actorId, { projectId: PROJECT });
  const resourceOf = (key: keyof typeof PRIVATE_IDS) => {
    const id = PRIVATE_IDS[key];
    if (key === "receipt") {
      const receipt = seed.receipts.find((item) => item.id === id)!;
      return { id, workspaceId: WS, projectId: PROJECT, scope: "project" as const, createdAt: receipt.startedAt };
    }
    const pool = key === "memory" ? seed.memories : key === "document" ? seed.documents : seed.skills;
    return pool.find((item) => item.id === id)!;
  };
  return Object.fromEntries((Object.keys(PRIVATE_IDS) as Array<keyof typeof PRIVATE_IDS>).map((key) => [
    key,
    isAudienceReadable({ dataset: refreshed, viewer, resource: resourceOf(key), resourceKind: KIND_OF[key] })
  ])) as Record<keyof typeof PRIVATE_IDS, boolean>;
}

describe("a refresh that reads no markings (review probe P3)", () => {
  it("records `unavailable` on a cold snapshot, so seat B sees none of seat A's private rows", async () => {
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] }
    });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["kernel", "host"] });

    expect(dataset.resourceMarkings).toHaveLength(0);
    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "unavailable" })]);
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    // The workspace owner reads every same-workspace audience, so owner flows keep working.
    expect(readPathVisibility(dataset, WORKSPACE_OWNER_ACTOR).isAudienceReadable)
      .toEqual({ memory: true, document: true, skill: true, receipt: true });
  });

  it("keeps a warm snapshot's evidence (and its explicit markings) through a refresh that reads none", async () => {
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] }
    });
    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["resourceAudience"] });
    const dataset = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["kernel", "host"] });

    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "complete" })]);
    expect(readPathVisibility(dataset, SEAT_B_ACTOR)).toEqual(NOTHING_VISIBLE);
    const viewerB = resolveResourceViewer(dataset, WS, SEAT_B_ACTOR, { projectId: PROJECT });
    const fresh = dataset.memories.find((memory) => memory.id === FRESH_UNMARKED_MEMORY)!;
    expect(isAudienceReadable({ dataset, viewer: viewerB, resource: fresh, resourceKind: "memory" })).toBe(true);
  });
});

describe("gated-row diets enforce audience markings whether implicit or declared", () => {
  // PR #987 declares source-load audience reads; the other reviewed diets still rely
  // on the refresh prerequisite to load the same markings.
  const labels = [
    "sync-skills",
    "coach:list",
    "hook-prompt",
    "hook-stop",
    "goal-link",
    "harness-report",
    "context-stats",
    "memory",
    "skill-forge",
    "load"
  ];

  it.each(labels)("%s: loads the markings, keeps seat A's own access and hides A's rows from seat B", async (label) => {
    const diet = hydrationSectionsForCliCommand(label) as SupabaseRefreshSectionName[];
    expect(diet, `${label} must still be a sectioned diet`).toBeDefined();
    if (label === "load") {
      expect(diet).toEqual(["kernel", "documents", "handoffs", "receipts", "resourceAudience", "executionControl"]);
    } else {
      expect(diet).not.toContain("resourceAudience");
    }

    const queries: NonNullable<FakeDbOptions["queries"]> = [];
    const seed = seedWithSeatAPrivateResources();
    const store = makeStore(structuredClone(seed), {
      rows: { resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] },
      queries
    });
    const refreshed = await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: diet });

    expect(queries.some((query) => query.table === "resource_scope_bindings")).toBe(true);
    expect(refreshed.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "complete" })]);
    expect(privateResourceAccess(seed, refreshed, SEAT_B_ACTOR)).toEqual({ memory: false, document: false, skill: false, receipt: false });
    expect(privateResourceAccess(seed, refreshed, SEAT_A_ACTOR)).toEqual({ memory: true, document: true, skill: true, receipt: true });
  });

  it("pins the seven audience reads added to every gated refresh, including a warm repeat", async () => {
    const audienceTables = [
      "owner_elevation_grants",
      "resource_contributors",
      "resource_crew_members",
      "resource_crews",
      "resource_promotions",
      "resource_scope_bindings",
      "resource_share_grants"
    ];
    const queries: NonNullable<FakeDbOptions["queries"]> = [];
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: privateMarkingRows() },
      queries
    });
    const audienceReads = () => queries
      .map((query) => query.table)
      .filter((table) => audienceTables.includes(table));

    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["memory"] });
    expect(audienceReads().sort()).toEqual(audienceTables);

    // refresh() has no audience TTL: a warm process pays the same bounded seven-read cost.
    queries.length = 0;
    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections: ["memory"] });
    expect(audienceReads().sort()).toEqual(audienceTables);
  });

  // PR #345 follow-up. The pin above filters to the seven known tables, so an EIGHTH read of a new
  // table under the audience facet would pass it unseen. These measure the facet by difference
  // instead, without naming any table outside the audience set.
  const AUDIENCE_TABLES = [
    "owner_elevation_grants",
    "resource_contributors",
    "resource_crew_members",
    "resource_crews",
    "resource_promotions",
    "resource_scope_bindings",
    "resource_share_grants"
  ];

  async function tablesRead(sections: SupabaseRefreshSectionName[]): Promise<string[]> {
    const queries: NonNullable<FakeDbOptions["queries"]> = [];
    const store = makeStore(seedWithSeatAPrivateResources(), {
      rows: { resource_scope_bindings: privateMarkingRows() },
      queries
    });
    await store.refresh({ workspaceId: WS, projectId: PROJECT }, { sections });
    return queries.map((query) => query.table).sort();
  }

  /** Multiset difference: every read in `left` that `right` does not also make. */
  function readsBeyond(left: string[], right: string[]): string[] {
    const remaining = [...right];
    return left.filter((table) => {
      const index = remaining.indexOf(table);
      if (index === -1) return true;
      remaining.splice(index, 1);
      return false;
    });
  }

  it("an ungated refresh pays no audience read, and the audience facet costs exactly the seven", async () => {
    const ungated = await tablesRead(["handoffs"]);
    expect(ungated.filter((table) => AUDIENCE_TABLES.includes(table))).toEqual([]);

    // Whatever the facet reads beyond a refresh that does not select it is its whole cost: a new
    // table, or a second read of a known one, lands here.
    const facet = await tablesRead(["resourceAudience"]);
    expect(readsBeyond(facet, ungated)).toEqual(AUDIENCE_TABLES);
  });

  it.each([["memory"], ["skills"], ["documents"]] as const)(
    "a %s refresh reads exactly what the same refresh naming resourceAudience reads",
    async (section) => {
      const implicit = await tablesRead([section]);
      const explicit = await tablesRead([section, "resourceAudience"]);
      expect(implicit).toEqual(explicit);
      expect(implicit.filter((table) => AUDIENCE_TABLES.includes(table))).toEqual(AUDIENCE_TABLES);
    }
  );
});

describe("withResourceAudienceForGatedSections", () => {
  it.each<[string, SupabaseRefreshSectionName[] | undefined, SupabaseRefreshSectionName[] | undefined]>([
    ["unsectioned refresh stays unsectioned", undefined, undefined],
    ["no gated facet: unchanged", ["kernel", "host", "receipts"], ["kernel", "host", "receipts"]],
    ["skills pulls resourceAudience", ["kernel", "skills"], ["kernel", "skills", "resourceAudience"]],
    ["memory pulls resourceAudience", ["memory"], ["memory", "resourceAudience"]],
    ["documents pulls resourceAudience", ["documents", "retrieval"], ["documents", "retrieval", "resourceAudience"]],
    ["the narrow contextSources diet pulls resourceAudience", ["kernel", "contextSources"], ["kernel", "contextSources", "resourceAudience"]],
    ["the knowledge alias pulls resourceAudience", ["knowledge"], ["knowledge", "resourceAudience"]],
    ["governance already carries resourceAudience", ["governance", "memory"], ["governance", "memory"]],
    ["explicit resourceAudience: unchanged", ["resourceAudience", "skills"], ["resourceAudience", "skills"]]
  ])("%s", (_label, sections, expected) => {
    expect(withResourceAudienceForGatedSections(sections)).toEqual(expected);
  });
});

// PR #214: `vault status --health` counts the documents an actor may read, the gardener's decision.
describe("vault status diet carries the gardener's visibility inputs", () => {
  const VAULT_LABELS = ["vault-status", "vault:status"] as const;

  it.each(VAULT_LABELS)("%s names resourceAudience and matches the gardener diet minus retrieval", (label) => {
    const vault = hydrationSectionsForCliCommand(label) as SupabaseRefreshSectionName[];
    const gardener = hydrationSectionsForCliCommand("document-gardener") as SupabaseRefreshSectionName[];
    expect(vault).toContain("resourceAudience");
    expect([...vault].sort()).toEqual(gardener.filter((section) => section !== "retrieval").sort());
  });

  it.each([...VAULT_LABELS, "document-gardener"])("%s: the lifecycle assessment hides seat A's private vault note from seat B", async (label) => {
    const seed = seedWithSeatAPrivateResources();
    const queries: NonNullable<FakeDbOptions["queries"]> = [];
    const store = makeStore(seed, {
      rows: { ...vaultHealthRows(seed), resource_scope_bindings: [...privateMarkingRows(), ...fillerMarkingRows(20)] },
      queries
    });
    const dataset = await store.refresh(
      { workspaceId: WS, projectId: PROJECT },
      { sections: hydrationSectionsForCliCommand(label) as SupabaseRefreshSectionName[] }
    );
    const visibleTo = (actorId: string) => assessDocumentLifecycle({
      dataset, workspaceId: WS, projectId: PROJECT, actorId, surface: "cli", contextSourceId: VAULT_SOURCE_ID, now: NOW
    }).map((assessment) => assessment.documentId).sort();

    expect(queries.some((query) => query.table === "resource_scope_bindings")).toBe(true);
    expect(dataset.resourceMarkingHorizons).toEqual([expect.objectContaining({ workspaceId: WS, state: "complete" })]);
    expect(visibleTo(SEAT_B_ACTOR)).toEqual([SHARED_VAULT_DOCUMENT_ID]);
    expect(visibleTo(SEAT_A_ACTOR)).toEqual([PRIVATE_IDS.document, SHARED_VAULT_DOCUMENT_ID].sort());
    expect(visibleTo("agent_without_a_seat")).toEqual([]);
  });
});
