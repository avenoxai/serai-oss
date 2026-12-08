import { describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrame } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import {
  AUTHORITY_ANNOTATION_KNOB,
  AUTHORITY_CONTEXT_ALIAS_KNOB,
  AUTHORITY_DEMOTION_KNOB,
  resolveAuthorityGates
} from "../src/retrieval/records.js";
import { DEFAULT_TUNING, PROMOTED_TUNING_OVERRIDE_KEYS } from "../src/tuning/index.js";
import { resolvedKnobValue } from "../src/tuning/intervention.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextFrameInclude, FactRecord, HubDataset } from "../src/types.js";

const NOW = new Date("2026-07-11T10:00:00.000Z");

function tuningWith(values: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(values)) {
    const knob = DEFAULT_TUNING.knobs[key];
    if (!knob) throw new Error(`missing tuning knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  const suffix = Object.entries(values)
    .map(([key, value]) => `${key.split(".").pop()}${value}`)
    .join("-");
  return { tuningVersion: `${DEFAULT_TUNING.tuningVersion}+split.${suffix || "none"}`, knobs };
}

function registryWith(values: Record<string, number>): HubTuning {
  const registry = tuningWith(values);
  return { ...registry, tuningVersion: `${DEFAULT_TUNING.tuningVersion}+test-registry` };
}

/** Two facts on the same triple: `fact_new` explicitly supersedes `fact_old`, and both carry an
 * identical value so no title/prose keyword can separate them. `fact_fresh` is the unrelated
 * live alternative demotion has to lift above the retired row. */
function authorityDataset(): HubDataset {
  const dataset = createDemoDataset();
  const base = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    entityType: "authority",
    predicate: "value",
    value: "authoritysplit canonical value",
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  } as const;
  dataset.facts = [
    { ...base, id: "fact_old", entityId: "setting" } as FactRecord,
    { ...base, id: "fact_new", entityId: "setting", supersedes: ["fact_old"] } as FactRecord,
    { ...base, id: "fact_fresh", entityId: "other" } as FactRecord
  ];
  return dataset;
}

const retrievalInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "authoritysplit canonical value",
  forceRefresh: true
};

const frameInput = {
  ...retrievalInput,
  include: ["documents", "memories", "facts"] as ContextFrameInclude[],
  maxFrameTokens: 999_999
};

describe("resolveAuthorityGates", () => {
  it("leaves both mechanisms off under DEFAULT_TUNING and under no tuning at all", () => {
    expect(resolveAuthorityGates()).toEqual({ demotion: false, annotation: false });
    expect(resolveAuthorityGates(DEFAULT_TUNING)).toEqual({ demotion: false, annotation: false });
  });

  it("treats the deprecated alias as implying BOTH successors while neither is explicitly set", () => {
    expect(resolveAuthorityGates(tuningWith({ [AUTHORITY_CONTEXT_ALIAS_KNOB]: 1 })))
      .toEqual({ demotion: true, annotation: true });
  });

  it("honors enabled successor registry defaults over a disabled deprecated alias", () => {
    const defaults = registryWith({
      [AUTHORITY_CONTEXT_ALIAS_KNOB]: 0,
      [AUTHORITY_DEMOTION_KNOB]: 1
    });

    expect(resolveAuthorityGates(undefined, defaults)).toEqual({ demotion: true, annotation: false });
  });

  it("allows an explicit successor override to disable an enabled registry default", () => {
    const defaults = registryWith({
      [AUTHORITY_CONTEXT_ALIAS_KNOB]: 1,
      [AUTHORITY_DEMOTION_KNOB]: 1
    });
    const tuning = {
      ...defaults,
      knobs: {
        ...defaults.knobs,
        [AUTHORITY_DEMOTION_KNOB]: { ...defaults.knobs[AUTHORITY_DEMOTION_KNOB]!, value: 0 }
      }
    };

    expect(resolveAuthorityGates(tuning, defaults).demotion).toBe(false);
  });

  describe.each([
    [AUTHORITY_DEMOTION_KNOB, "demotion", "annotation"],
    [AUTHORITY_ANNOTATION_KNOB, "annotation", "demotion"]
  ] as const)("precedence matrix for %s", (successorKey, gate, otherGate) => {
    // One row per (successor registry default, successor override, alias override). "unset" means
    // the override map does not name the key. The alias registry default stays 0, as it is in the
    // shipped registry. `expected` is written out by hand from the card's rule (successor on wins;
    // otherwise the alias applies unless the successor was moved off its default), not computed
    // from the code under test. Rows marked NEWLY ON are the only ones whose answer differs from
    // the pre-fix resolver: each turns a gate ON that used to be off, and no row turns one off.
    type Override = "unset" | 0 | 1;
    const rows: Array<[successorDefault: 0 | 1, successor: Override, alias: Override, expected: boolean]> = [
      [0, "unset", "unset", false],
      [0, "unset", 0, false],
      [0, "unset", 1, true],
      [0, 0, "unset", false],
      [0, 0, 0, false],
      // Explicit 0 is byte-identical to the 0 default, so the alias still implies the gate.
      [0, 0, 1, true],
      [0, 1, "unset", true],
      [0, 1, 0, true],
      [0, 1, 1, true],
      [1, "unset", "unset", true], // NEWLY ON
      [1, "unset", 0, true], // NEWLY ON
      [1, "unset", 1, true],
      // An explicit 0 against a default of 1 is a veto, and it beats an enabled alias.
      [1, 0, "unset", false],
      [1, 0, 0, false],
      [1, 0, 1, false],
      [1, 1, "unset", true], // NEWLY ON
      [1, 1, 0, true], // NEWLY ON
      [1, 1, 1, true]
    ];

    function overridesFor(successor: Override, alias: Override): Record<string, number> {
      const overrides: Record<string, number> = {};
      if (successor !== "unset") overrides[successorKey] = successor;
      if (alias !== "unset") overrides[AUTHORITY_CONTEXT_ALIAS_KNOB] = alias;
      return overrides;
    }

    /** What applyTuningOverrides produces: the sparse override map flattened onto the registry. */
    function resolvedOn(registry: HubTuning, overrides: Record<string, number>): HubTuning {
      const knobs = { ...registry.knobs };
      for (const [key, value] of Object.entries(overrides)) knobs[key] = { ...registry.knobs[key]!, value };
      return { tuningVersion: `${registry.tuningVersion}+matrix`, knobs };
    }

    /** The same intent minted as a partial tuning: only the overridden gate keys exist at all. */
    function partialOn(registry: HubTuning, overrides: Record<string, number>): HubTuning {
      const knobs: HubTuning["knobs"] = {};
      for (const [key, value] of Object.entries(overrides)) knobs[key] = { ...registry.knobs[key]!, value };
      return { tuningVersion: "partial+matrix", knobs };
    }

    it.each(rows)(
      "successor default %s, successor %s, alias %s -> %s",
      (successorDefault, successor, alias, expected) => {
        const registry = registryWith({ [AUTHORITY_CONTEXT_ALIAS_KNOB]: 0, [successorKey]: successorDefault });
        const overrides = overridesFor(successor, alias);
        // The other successor sits at its shipped 0 default with no override, so it follows the alias.
        const want = { [gate]: expected, [otherGate]: alias === 1 };

        expect(resolveAuthorityGates(resolvedOn(registry, overrides), registry)).toEqual(want);
        expect(resolveAuthorityGates(partialOn(registry, overrides), registry)).toEqual(want);
      }
    );

    it.each([0, 1] as const)(
      "agrees with the intervention table's resolvedKnobValue under a successor default of %s",
      (successorDefault) => {
        const registry = registryWith({ [AUTHORITY_CONTEXT_ALIAS_KNOB]: 0, [successorKey]: successorDefault });
        for (const [, successor, alias] of rows.filter((row) => row[0] === successorDefault)) {
          const tuning = resolvedOn(registry, overridesFor(successor, alias));
          expect(
            resolveAuthorityGates(tuning, registry)[gate],
            JSON.stringify({ successorDefault, successor, alias })
          ).toBe(Number(resolvedKnobValue(successorKey, tuning, registry)) > 0);
        }
      }
    );
  });

  it.each([
    [AUTHORITY_DEMOTION_KNOB, { demotion: true, annotation: false }],
    [AUTHORITY_ANNOTATION_KNOB, { demotion: false, annotation: true }]
  ])("lets %s switch exactly one mechanism with the alias untouched", (knobKey, expected) => {
    expect(resolveAuthorityGates(tuningWith({ [knobKey]: 1 }))).toEqual(expected);
  });

  it("lets an explicit successor stand alongside the alias without changing the other half", () => {
    expect(resolveAuthorityGates(tuningWith({
      [AUTHORITY_CONTEXT_ALIAS_KNOB]: 1,
      [AUTHORITY_ANNOTATION_KNOB]: 1
    }))).toEqual({ demotion: true, annotation: true });
  });

  it("cannot read an explicit 0 as a veto: a resolved tuning carries no override provenance", () => {
    // Documented limitation, pinned so it is a decision and not a surprise: applyTuningOverrides
    // flattens the sparse override map onto the registry, so a successor written as 0 is
    // byte-identical to an unset successor. The alias therefore still implies both.
    expect(resolveAuthorityGates(tuningWith({
      [AUTHORITY_CONTEXT_ALIAS_KNOB]: 1,
      [AUTHORITY_DEMOTION_KNOB]: 0
    }))).toEqual({ demotion: true, annotation: true });
  });

  it("keeps every explicit-off combination equal to the default (all mechanisms dark)", () => {
    expect(resolveAuthorityGates(tuningWith({
      [AUTHORITY_CONTEXT_ALIAS_KNOB]: 0,
      [AUTHORITY_DEMOTION_KNOB]: 0,
      [AUTHORITY_ANNOTATION_KNOB]: 0
    }))).toEqual({ demotion: false, annotation: false });
  });

  it("resolves a PARTIAL tuning minted before the split instead of throwing", () => {
    // A tuning written before the successors existed literally cannot carry them, and the L2
    // prompt capsule is handed hand-built knob maps. An absent gate key reads its registry
    // default; the alias it does carry keeps its exact prior meaning.
    const aliasOnly: HubTuning = {
      tuningVersion: "pre-split.alias-only",
      knobs: { [AUTHORITY_CONTEXT_ALIAS_KNOB]: { ...DEFAULT_TUNING.knobs[AUTHORITY_CONTEXT_ALIAS_KNOB]!, value: 1 } }
    };
    expect(aliasOnly.knobs[AUTHORITY_DEMOTION_KNOB]).toBeUndefined();
    expect(aliasOnly.knobs[AUTHORITY_ANNOTATION_KNOB]).toBeUndefined();
    expect(resolveAuthorityGates(aliasOnly)).toEqual({ demotion: true, annotation: true });
  });

  it("treats a tuning carrying none of the three gate knobs as fully dark", () => {
    const unrelated: HubTuning = {
      tuningVersion: "pre-split.unrelated",
      knobs: { "retrieval.cosineFloor": { ...DEFAULT_TUNING.knobs["retrieval.cosineFloor"]! } }
    };
    expect(resolveAuthorityGates(unrelated)).toEqual({ demotion: false, annotation: false });
    expect(resolveAuthorityGates(undefined)).toEqual({ demotion: false, annotation: false });
  });

  it("still resolves a partial tuning that carries only one successor", () => {
    const annotationOnly: HubTuning = {
      tuningVersion: "pre-split.annotation-only",
      knobs: { [AUTHORITY_ANNOTATION_KNOB]: { ...DEFAULT_TUNING.knobs[AUTHORITY_ANNOTATION_KNOB]!, value: 1 } }
    };
    expect(resolveAuthorityGates(annotationOnly)).toEqual({ demotion: false, annotation: true });
  });

  it("promotes both successors onto the workspace override allowlist", () => {
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain(AUTHORITY_DEMOTION_KNOB);
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain(AUTHORITY_ANNOTATION_KNOB);
    expect(PROMOTED_TUNING_OVERRIDE_KEYS).toContain(AUTHORITY_CONTEXT_ALIAS_KNOB);
  });
});

describe("split authority knobs in the live paths", () => {
  it("keeps DEFAULT_TUNING ranking and frame bytes identical to an explicit all-off tuning", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const allOff = tuningWith({
        [AUTHORITY_CONTEXT_ALIAS_KNOB]: 0,
        [AUTHORITY_DEMOTION_KNOB]: 0,
        [AUTHORITY_ANNOTATION_KNOB]: 0
      });

      const defaultRanking = retrieveForContext(dataset, retrievalInput, NOW);
      const offRanking = retrieveForContext(dataset, { ...retrievalInput, tuning: allOff }, NOW);
      expect(offRanking.items.map((item) => item.sourceId)).toEqual(defaultRanking.items.map((item) => item.sourceId));
      expect(offRanking.items.map((item) => item.score)).toEqual(defaultRanking.items.map((item) => item.score));

      const defaultFrame = JSON.stringify(buildContextFrame(dataset, frameInput));
      const offFrame = JSON.stringify(buildContextFrame(dataset, { ...frameInput, tuning: allOff }));
      expect(offFrame).toBe(defaultFrame);
      expect(offFrame).not.toContain("[authority:");
      expect(offFrame).not.toContain("authorityStatus");
    } finally {
      vi.useRealTimers();
    }
  });

  it("demotes without annotating when only the demotion knob is set", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const tuning = tuningWith({ [AUTHORITY_DEMOTION_KNOB]: 1 });

      const off = retrieveForContext(dataset, retrievalInput, NOW);
      const on = retrieveForContext(dataset, { ...retrievalInput, tuning }, NOW);
      const offOrder = off.items.map((item) => item.sourceId);
      const onOrder = on.items.map((item) => item.sourceId);
      // A tight resolved budget may drop the retired row entirely; rank it as +Infinity so the
      // invariant reads the same whether demotion reorders it or evicts it.
      const rank = (order: string[], sourceId: string) => {
        const index = order.indexOf(sourceId);
        return index === -1 ? Number.POSITIVE_INFINITY : index;
      };
      expect(offOrder).toContain("fact_old");
      expect(rank(onOrder, "fact_old")).toBeGreaterThan(rank(offOrder, "fact_old"));
      expect(rank(onOrder, "fact_old")).toBeGreaterThan(rank(onOrder, "fact_fresh"));
      expect(rank(onOrder, "fact_old")).toBeGreaterThan(rank(onOrder, "fact_new"));

      const bundle = buildContextBundle(dataset, { ...frameInput, tuning });
      const retired = bundle.facts.find((fact) => fact.id === "fact_old") as
        | (FactRecord & { authorityStatus?: string })
        | undefined;
      expect(retired?.authorityStatus).toBeUndefined();
      expect(JSON.stringify(buildContextFrame(dataset, { ...frameInput, tuning })))
        .not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("annotates without demoting when only the annotation knob is set", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const tuning = tuningWith({ [AUTHORITY_ANNOTATION_KNOB]: 1 });

      const off = retrieveForContext(dataset, retrievalInput, NOW);
      const on = retrieveForContext(dataset, { ...retrievalInput, tuning }, NOW);
      expect(on.items.map((item) => item.sourceId)).toEqual(off.items.map((item) => item.sourceId));
      expect(on.items.map((item) => item.score)).toEqual(off.items.map((item) => item.score));

      const bundle = buildContextBundle(dataset, { ...frameInput, tuning });
      const retired = bundle.facts.find((fact) => fact.id === "fact_old") as
        | (FactRecord & { authorityStatus?: string })
        | undefined;
      const current = bundle.facts.find((fact) => fact.id === "fact_new") as
        | (FactRecord & { authorityStatus?: string })
        | undefined;
      expect(retired?.authorityStatus).toBe("superseded");
      expect(current?.authorityStatus).toBe("current");

      const frame = buildContextFrame(dataset, { ...frameInput, tuning });
      expect(frame.included?.facts?.find((fact) => fact.id === "fact_old")?.value)
        .toContain("[authority: superseded]");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reproduces the deprecated alias arm exactly with both successors set", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const alias = tuningWith({ [AUTHORITY_CONTEXT_ALIAS_KNOB]: 1 });
      const split = tuningWith({ [AUTHORITY_DEMOTION_KNOB]: 1, [AUTHORITY_ANNOTATION_KNOB]: 1 });

      const aliasRanking = retrieveForContext(dataset, { ...retrievalInput, tuning: alias }, NOW);
      const splitRanking = retrieveForContext(dataset, { ...retrievalInput, tuning: split }, NOW);
      expect(splitRanking.items.map((item) => item.sourceId))
        .toEqual(aliasRanking.items.map((item) => item.sourceId));
      expect(splitRanking.items.map((item) => item.score))
        .toEqual(aliasRanking.items.map((item) => item.score));

      const aliasFacts = buildContextBundle(dataset, { ...frameInput, tuning: alias }).facts;
      const splitFacts = buildContextBundle(dataset, { ...frameInput, tuning: split }).facts;
      expect(JSON.stringify(splitFacts)).toBe(JSON.stringify(aliasFacts));
    } finally {
      vi.useRealTimers();
    }
  });
});
