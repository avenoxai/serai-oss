import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { resolveRetrievalQueryContext, retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextBundleInput, HubDataset } from "../src/types.js";

const NOW = new Date("2026-08-08T12:00:00.000Z");
const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
/** The terminal fallback of the query chain — 13.7% of live retrieval receipts carried it. */
const GENERIC_BOOT_QUERY = "workspace context";

function tuning(enabled: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.bootQueryBasisEnabled"]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+bootquery.${enabled}`,
    knobs: { ...DEFAULT_TUNING.knobs, "retrieval.bootQueryBasisEnabled": { ...knob, value: enabled } }
  };
}

function datasetWithProject(project: { name: string; slug?: string; about?: string }): HubDataset {
  const dataset = createDemoDataset();
  const target = dataset.projects.find((item) => item.id === PROJECT_ID);
  if (!target) throw new Error("demo project missing");
  target.name = project.name;
  target.slug = project.slug ?? target.slug;
  target.about = project.about;
  return dataset;
}

/** A bare filesystem SessionStart: no task, no taskHint, no eventName in the bundle input. */
function bootInput(overrides: Partial<ContextBundleInput> = {}): ContextBundleInput {
  return {
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    actorId: "agent_codex",
    surface: "claude-code",
    ...overrides
  };
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("retrieval.bootQueryBasisEnabled boot-query basis", () => {
  it("pins the incumbent defect while dark: a bare boot retrieves on the literal constant", () => {
    const dataset = datasetWithProject({ name: "Settlement Ledger", about: "payout arbitration" });
    const resolved = resolveRetrievalQueryContext(dataset, bootInput({ tuning: DEFAULT_TUNING }));

    expect(resolved.query).toBe(GENERIC_BOOT_QUERY);
    expect(resolved.exactAnchorQuery).toBe(GENERIC_BOOT_QUERY);
  });

  it("derives the basis from project identity when enabled", () => {
    const dataset = datasetWithProject({
      name: "Settlement Ledger",
      slug: "settlement-ledger",
      about: "payout arbitration across lanes"
    });
    const resolved = resolveRetrievalQueryContext(dataset, bootInput({ tuning: tuning(1) }));

    expect(resolved.query).not.toBe(GENERIC_BOOT_QUERY);
    expect(resolved.query).toContain("Settlement Ledger");
    expect(resolved.query).toContain("settlement-ledger");
    expect(resolved.query).toContain("payout arbitration across lanes");
    expect(resolved.exactAnchorQuery).toBe(resolved.query);
  });

  it("prefers a bound session intent over project identity and never duplicates it", () => {
    const dataset = datasetWithProject({ name: "Settlement Ledger", about: "payout arbitration" });
    const intent = "harden the approval gate";
    const resolved = resolveRetrievalQueryContext(
      dataset,
      bootInput({ tuning: tuning(1), sessionIntent: intent })
    );

    expect(resolved.query).toContain(intent);
    expect(resolved.query).not.toContain("Settlement Ledger");
    // buildIntentAwareQuery must not append the intent a second time on top of an intent basis.
    expect(occurrences(resolved.query, intent)).toBe(1);
    expect(resolved.exactAnchorQuery).toBe(intent);
  });

  it.each<[string, Partial<ContextBundleInput>]>([
    ["taskHint", { taskHint: "fix the settlement receipt chain" }],
    ["task", { task: "fix the settlement receipt chain" }],
    ["eventName", { eventName: "PostToolUse" }]
  ])("leaves the %s path byte-identical when enabled — only the terminal fallback moves", (_label, overrides) => {
    const dataset = datasetWithProject({ name: "Settlement Ledger", about: "payout arbitration" });
    const off = resolveRetrievalQueryContext(dataset, bootInput({ ...overrides, tuning: DEFAULT_TUNING }));
    const on = resolveRetrievalQueryContext(dataset, bootInput({ ...overrides, tuning: tuning(1) }));

    expect(on.query).toBe(off.query);
    expect(on.exactAnchorQuery).toBe(off.exactAnchorQuery);
    expect(on.rule.name).toBe(off.rule.name);
    expect(on.sourceWeights).toEqual(off.sourceWeights);
  });

  it("keeps the literal as the fallback when there is no session signal at all", () => {
    const dataset = createDemoDataset();
    const resolved = resolveRetrievalQueryContext(
      dataset,
      bootInput({ projectId: undefined, tuning: tuning(1) })
    );

    expect(resolved.query).toBe(GENERIC_BOOT_QUERY);
  });

  it("skips an id-equal or uuid-shaped slug — those carry no retrievable text", () => {
    const uuidSlug = "0b7e4a52-9c1d-4f6e-8a3b-2d5c7e9f1a4b";
    const uuidDataset = datasetWithProject({ name: "Settlement Ledger", slug: uuidSlug });
    const idSlugDataset = datasetWithProject({ name: "Settlement Ledger", slug: PROJECT_ID });

    const withUuidSlug = resolveRetrievalQueryContext(uuidDataset, bootInput({ tuning: tuning(1) }));
    const withIdSlug = resolveRetrievalQueryContext(idSlugDataset, bootInput({ tuning: tuning(1) }));

    expect(withUuidSlug.query).toBe("Settlement Ledger");
    expect(withIdSlug.query).toBe("Settlement Ledger");
  });

  it("caps the derived basis so a long project blurb cannot become the whole query", () => {
    const dataset = datasetWithProject({
      name: "Settlement Ledger",
      slug: "settlement-ledger",
      about: "payout arbitration ".repeat(40)
    });
    const resolved = resolveRetrievalQueryContext(dataset, bootInput({ tuning: tuning(1) }));

    expect(resolved.exactAnchorQuery.length).toBeLessThanOrEqual(160);
    expect(resolved.exactAnchorQuery.endsWith("...")).toBe(true);
  });

  it("collapses whitespace so the basis is a single retrievable line", () => {
    const dataset = datasetWithProject({
      name: "  Settlement\n  Ledger  ",
      slug: " settlement-ledger ",
      about: "payout\t\tarbitration"
    });
    const resolved = resolveRetrievalQueryContext(dataset, bootInput({ tuning: tuning(1) }));

    expect(resolved.exactAnchorQuery).toBe("Settlement Ledger settlement-ledger payout arbitration");
  });

  it("carries the derived basis into the retrieval receipt query for a bare boot", () => {
    const dataset = datasetWithProject({ name: "Settlement Ledger", about: "payout arbitration" });
    const off = retrieveForContext(dataset, bootInput({ tuning: DEFAULT_TUNING, forceRefresh: true }), NOW);
    const on = retrieveForContext(dataset, bootInput({ tuning: tuning(1), forceRefresh: true }), NOW);

    expect(off.receipt.query).toBe(GENERIC_BOOT_QUERY);
    expect(on.receipt.query).not.toBe(GENERIC_BOOT_QUERY);
    expect(on.receipt.query).toContain("Settlement Ledger");
    // Query formation only: the knob must not move the budget tier the boot resolved.
    expect(on.receipt.budget).toEqual(off.receipt.budget);
  });
});
