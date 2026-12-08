import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import {
  isSectionExplicitlySelected,
  normalizeRefreshSections,
  shouldRefreshSection,
  type SupabaseRefreshSectionName
} from "../src/supabase/refresh-config.js";
import {
  SKILL_FORGE_OBSERVATION_PROJECTION_VIEW,
  SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW
} from "../src/supabase/repositories/skills.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { hydrationPlanForCliCommand, hydrationSectionsForCliCommand, hydrationSectionsForMcpTool } from "../src/store/hydration.js";

// `skill_forge_observations` accounted for 48.7% of ALL database execution time, dominated by a
// `SELECT *` full-corpus keyset walk measured at 13,871 calls / 2,873s / 207ms mean over a 19.6h
// window — roughly 217 complete table walks a day. The cause was not a caller asking for history:
// it was `shouldRefreshSection(undefined, section)` answering TRUE for every section, so an
// UNSECTIONED refresh silently took the full-history branch. These tests pin the narrower question
// the branch now asks, and pin that the two commands which genuinely need the corpus still ask for
// it by name.

const ALL: SupabaseRefreshSectionName[] = ["skillForgeObservations", "skillForgeObservationWindow"];

function selection(sections: SupabaseRefreshSectionName[] | undefined) {
  return normalizeRefreshSections(sections);
}

describe("isSectionExplicitlySelected", () => {
  it("returns false for an unsectioned refresh — the whole point of the helper", () => {
    // shouldRefreshSection says TRUE here. That divergence IS the fix; if these two ever agree on
    // an undefined selection, the full-corpus walk is reachable by accident again.
    expect(isSectionExplicitlySelected(undefined, "skillForgeObservations")).toBe(false);
    expect(shouldRefreshSection(undefined, "skillForgeObservations")).toBe(true);
  });

  it("returns false for an empty section list, which normalizes to undefined", () => {
    expect(isSectionExplicitlySelected(selection([]), "skillForgeObservations")).toBe(false);
  });

  it("returns true when the section is named directly", () => {
    expect(isSectionExplicitlySelected(selection(["skillForgeObservations"]), "skillForgeObservations")).toBe(true);
  });

  it("returns false when a DIFFERENT section is named", () => {
    expect(isSectionExplicitlySelected(selection(["skills", "receipts"]), "skillForgeObservations")).toBe(false);
  });

  it("does not treat the bounded window as a request for full history", () => {
    // Load-bearing: the two facets project into the same in-memory array, so a helper that
    // conflated them would restore the exact regression this change removes.
    expect(isSectionExplicitlySelected(selection(["skillForgeObservationWindow"]), "skillForgeObservations")).toBe(false);
  });

  it("does not grant kernel the exemption shouldRefreshSection gives it", () => {
    // shouldRefreshSection hard-codes kernel TRUE because refresh() always re-reads it. Inheriting
    // that here would make the helper answer a question it was not asked.
    expect(shouldRefreshSection(selection(["skills"]), "kernel")).toBe(true);
    expect(isSectionExplicitlySelected(selection(["skills"]), "kernel")).toBe(false);
    expect(isSectionExplicitlySelected(selection(["kernel"]), "kernel")).toBe(true);
  });

  it.each(ALL)("is self-selecting for %s", (section) => {
    expect(isSectionExplicitlySelected(selection([section]), section)).toBe(true);
  });
});

describe("CLI commands that need the full Forge corpus still name it", () => {
  it("omits the observation projection for a declared no-skill closeout", () => {
    const declared = hydrationSectionsForCliCommand("skill-forge", { noSkillReason: "One-off repair." });
    expect(declared).toContain("kernel");
    expect(declared).toContain("receipts");
    expect(declared).not.toContain("skillForgeObservationWindow");
    expect(hydrationSectionsForCliCommand("skill-forge")).toContain("skillForgeObservationWindow");
    for (const tool of ["hub_skill_forge", "hub_evaluate_skill_forge"]) {
      expect(hydrationSectionsForMcpTool(tool, { noSkillReason: "One-off repair." }))
        .not.toContain("skillForgeObservationWindow");
      expect(hydrationSectionsForMcpTool(tool)).toContain("skillForgeObservationWindow");
      expect(hydrationSectionsForMcpTool(tool, { skillCloseoutUnavailable: "no_session_scope" }))
        .not.toContain("skillForgeObservationWindow");
    }
    expect(hydrationSectionsForCliCommand("skill-forge", { skillCloseoutUnavailable: "no_session_scope" }))
      .not.toContain("skillForgeObservationWindow");
  });
  // If either of these regresses to the bounded window, aggregation silently narrows its input
  // instead of failing, so pin them by name rather than trusting the comment in hydration.ts.
  it.each(["skill-forge-aggregate", "gardener-run"])("%s selects skillForgeObservations", (command) => {
    const sections = hydrationSectionsForCliCommand(command);
    expect(sections).toBeDefined();
    expect(isSectionExplicitlySelected(selection([...sections!]), "skillForgeObservations")).toBe(true);
  });

  it.each(["skill-forge", "skill-forge-feedback", "skill-forge-dismiss", "skill-curation"])(
    "%s takes the bounded window, not the corpus",
    (command) => {
      const sections = hydrationSectionsForCliCommand(command);
      expect(sections).toBeDefined();
      const selected = selection([...sections!]);
      expect(isSectionExplicitlySelected(selected, "skillForgeObservations")).toBe(false);
      expect(shouldRefreshSection(selected, "skillForgeObservationWindow")).toBe(true);
    }
  );

  it("leaves an unmapped command on the bounded window", () => {
    // Core labels an unmapped diet `none`; the CLI rejects unknown verbs before store access
    // and bounds real-but-undieted dispatch labels through its existing fallback. The wire
    // projection alone remains undefined, so explicit full-history selection must stay false.
    expect(hydrationPlanForCliCommand("definitely-not-a-real-verb")).toEqual({ kind: "none" });
    const sections = hydrationSectionsForCliCommand("definitely-not-a-real-verb");
    expect(sections).toBeUndefined();
    expect(isSectionExplicitlySelected(selection(sections), "skillForgeObservations")).toBe(false);
  });
});

/** Records the column list every `.select()` asks for, per table. */
function makeColumnRecordingClient(): { client: SupabaseClient; selects: { table: string; columns: string }[] } {
  const selects: { table: string; columns: string }[] = [];

  function makeBuilder(table: string) {
    let single = false;
    const builder: Record<string, unknown> = {
      select: (columns?: string) => {
        selects.push({ table, columns: columns ?? "" });
        return builder;
      },
      eq: () => builder,
      is: () => builder,
      or: () => builder,
      gt: () => builder,
      gte: () => builder,
      lt: () => builder,
      in: () => builder,
      not: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      abortSignal: () => builder,
      maybeSingle: () => {
        single = true;
        return builder;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
        const data = single
          ? table === "workspaces"
            ? { id: "ws_demo", owner_id: "owner_demo", slug: "northwind" }
            : null
          : [];
        return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
      }
    };
    return builder;
  }

  return {
    client: { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient,
    selects
  };
}

async function forgeSelects(
  sections: SupabaseRefreshSectionName[] | undefined
): Promise<Array<{ table: string; columns: string }>> {
  const { client, selects } = makeColumnRecordingClient();
  const store = new SupabaseHubStore(createDemoDataset(), {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client
  });
  await store.refresh({ workspaceId: "ws_demo" }, sections ? { sections } : undefined);
  return selects.filter((entry) => entry.table === SKILL_FORGE_OBSERVATION_PROJECTION_VIEW ||
    entry.table === SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW);
}

describe("which Forge observation query an unsectioned refresh actually issues", () => {
  it("an UNSECTIONED refresh takes the embedding-free bounded projection", async () => {
    const selects = await forgeSelects(undefined);
    expect(selects).toEqual([{ table: SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW, columns: "*" }]);
  });

  it("an EXPLICIT skillForgeObservations refresh still gets the full corpus", async () => {
    // Aggregation and the gardener depend on this branch; narrowing it would silently shrink their
    // input rather than fail, so pin it in the same file as the narrowing.
    const selects = await forgeSelects(["skillForgeObservations"]);
    expect(selects).toEqual([{ table: SKILL_FORGE_OBSERVATION_PROJECTION_VIEW, columns: "*" }]);
  });

  it("an explicit bounded-window refresh gets the window", async () => {
    const selects = await forgeSelects(["skillForgeObservationWindow"]);
    expect(selects).toEqual([{ table: SKILL_FORGE_OBSERVATION_WINDOW_PROJECTION_VIEW, columns: "*" }]);
  });

  it("issues exactly ONE observation query either way — the facets share one projection", async () => {
    // Both facets hydrate dataset.skillForgeObservations. Two queries would mean the second
    // overwrote the first, which is how a "fix" here could quietly keep paying the full walk.
    expect(await forgeSelects(undefined)).toHaveLength(1);
    expect(await forgeSelects(["skillForgeObservations"])).toHaveLength(1);
    expect(await forgeSelects(["skillForgeObservations", "skillForgeObservationWindow"])).toHaveLength(1);
  });

  it("full history wins when BOTH facets are named", async () => {
    const selects = await forgeSelects(["skillForgeObservationWindow", "skillForgeObservations"]);
    expect(selects).toEqual([{ table: SKILL_FORGE_OBSERVATION_PROJECTION_VIEW, columns: "*" }]);
  });

  it("a refresh naming unrelated sections issues no corpus walk", async () => {
    expect(await forgeSelects(["host"])).toEqual([]);
  });
});
