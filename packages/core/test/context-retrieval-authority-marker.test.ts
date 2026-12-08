import { describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrame, buildContextFrameFromBundle } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import {
  AUTHORITY_ANNOTATION_KNOB,
  AUTHORITY_CONTEXT_ALIAS_KNOB,
  AUTHORITY_DEMOTION_KNOB
} from "../src/retrieval/records.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { FactRecord, HubDataset, RetrievalItem } from "../src/types.js";

const NOW = new Date("2026-07-11T10:00:00.000Z");
const EVIDENCE_KNOB = "frame.evidencePresentationEnabled";

function tuningWith(values: Record<string, number>): HubTuning {
  const knobs = { ...DEFAULT_TUNING.knobs };
  for (const [key, value] of Object.entries(values)) {
    const knob = DEFAULT_TUNING.knobs[key];
    if (!knob) throw new Error(`missing tuning knob ${key}`);
    knobs[key] = { ...knob, value };
  }
  const suffix = Object.entries(values).map(([key, value]) => `${key.split(".").pop()}${value}`).join("-");
  return { tuningVersion: `${DEFAULT_TUNING.tuningVersion}+marker.${suffix || "none"}`, knobs };
}

/** `fact_new` explicitly supersedes `fact_old`; both carry the SAME value so no keyword can
 * separate them — exactly the conflict shape where two contradicting rows would otherwise reach
 * the agent looking byte-identical. */
function supersessionDataset(): HubDataset {
  const dataset = createDemoDataset();
  const base = {
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    entityType: "authority",
    entityId: "setting",
    predicate: "value",
    value: "markerprobe canonical deployment endpoint",
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  } as const;
  dataset.facts = [
    { ...base, id: "fact_old" } as FactRecord,
    { ...base, id: "fact_new", supersedes: ["fact_old"] } as FactRecord
  ];
  return dataset;
}

const baseInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "markerprobe canonical deployment endpoint",
  forceRefresh: true,
  maxFrameTokens: 999_999
};

function contentBySourceId(items: RetrievalItem[]): Map<string, string> {
  return new Map(items.map((item) => [item.sourceId, item.content]));
}

/** Injects a fully controlled item list so metadata boundaries (invalidAt, confidence,
 * supersededBy) can be exercised exactly, the way the evidence-presentation suite does. */
function bundleWithItems(dataset: HubDataset, items: RetrievalItem[], tuning: HubTuning) {
  const base = retrieveForContext(dataset, baseInput, NOW);
  const retrieval = {
    ...base,
    items,
    citations: [],
    receipt: { ...base.receipt, itemIds: items.map((item) => item.id), citationIds: [] },
    summary: { ...base.summary, sourceCounts: { memories: items.length } }
  };
  return buildContextBundle(dataset, { ...baseInput, tuning }, { retrieval });
}

function frameWithItems(dataset: HubDataset, items: RetrievalItem[], tuning: HubTuning) {
  return buildContextFrameFromBundle(bundleWithItems(dataset, items, tuning), { tuning, maxFrameTokens: 999_999 });
}

function syntheticItem(sourceId: string, metadata?: Record<string, unknown>): RetrievalItem {
  return {
    id: `item_${sourceId}`,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    sourceKind: "memories",
    sourceId,
    title: sourceId,
    content: `${sourceId} body`,
    score: 0.1,
    tokenCount: 4,
    citationId: `citation_${sourceId}`,
    scopePath: `memories/${sourceId}`,
    semanticPath: sourceId,
    redactedForEmbedding: false,
    ...(metadata ? { metadata } : {})
  };
}

describe("authority marking on frame.retrieval.items", () => {
  it("marks the superseded row on a DEFAULT frame that passes no include[] at all", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      const tuning = tuningWith({ [AUTHORITY_ANNOTATION_KNOB]: 1 });
      const frame = buildContextFrame(dataset, { ...baseInput, tuning });
      const byId = contentBySourceId(frame.retrieval.items);

      // The pre-existing render path (renderAuthorityValue over included.*) is dark here: the
      // caller asked for no sections, so the marker had to reach the retrieval evidence itself.
      expect(frame.included?.facts).toBeUndefined();
      expect(byId.get("fact_old")).toContain("[authority: superseded]");
      expect(byId.get("fact_new")).toBeDefined();
      expect(byId.get("fact_new")).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("appends the marker after the provenance suffix when evidence presentation is also on", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      const tuning = tuningWith({ [AUTHORITY_ANNOTATION_KNOB]: 1, [EVIDENCE_KNOB]: 1 });
      const byId = contentBySourceId(buildContextFrame(dataset, { ...baseInput, tuning }).retrieval.items);

      expect(byId.get("fact_old")).toMatch(/\(source: memories\/fact_old .* · as of .* · .*\) \[authority: superseded\]$/);
      expect(byId.get("fact_new")).toContain("(source: memories/fact_new");
      expect(byId.get("fact_new")).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the frame byte-identical to DEFAULT_TUNING while annotation is dark", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      const incumbent = JSON.stringify(buildContextFrame(dataset, baseInput));
      const explicitOff = JSON.stringify(buildContextFrame(dataset, {
        ...baseInput,
        tuning: tuningWith({
          [AUTHORITY_ANNOTATION_KNOB]: 0,
          [AUTHORITY_DEMOTION_KNOB]: 0,
          [AUTHORITY_CONTEXT_ALIAS_KNOB]: 0
        })
      }));
      expect(explicitOff).toBe(incumbent);
      expect(incumbent).not.toContain("[authority:");
      expect(incumbent).not.toContain("retiredSourceIds");
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks a demotion-only arm not at all — demotion reorders, annotation labels", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      const frame = buildContextFrame(dataset, {
        ...baseInput,
        tuning: tuningWith({ [AUTHORITY_DEMOTION_KNOB]: 1, [EVIDENCE_KNOB]: 1 })
      });
      expect(JSON.stringify(frame.retrieval.items)).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks nothing when the BUNDLE was compiled with annotation dark, even if the frame asks for it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      // Two supersession edges of different provenance: `fact_old` is retired by a DURABLE
      // `supersedes` edge (only the bundle's retired set knows it), `mem_supersededby` carries the
      // edge in its own metadata (the frame can see it unaided). `buildContextFrameFromBundle` is
      // exported, so a caller can hand it a bundle compiled under a different tuning than the
      // frame's — and then only the metadata edge is visible, which marks half the rows.
      const items = [
        syntheticItem("fact_old"),
        syntheticItem("mem_supersededby", { supersededBy: "mem_replacement" })
      ];
      const annotationOn = tuningWith({ [AUTHORITY_ANNOTATION_KNOB]: 1 });

      // Guard the guard: with bundle and frame agreeing, BOTH rows mark — the fixture is live.
      const agreed = contentBySourceId(frameWithItems(dataset, items, annotationOn).retrieval.items);
      expect(agreed.get("fact_old")).toContain("[authority: superseded]");
      expect(agreed.get("mem_supersededby")).toContain("[authority: superseded]");

      const darkBundle = bundleWithItems(dataset, items, DEFAULT_TUNING);
      expect(darkBundle.retiredSourceIds, "the bundle must be un-annotated for this pin to bite").toBeUndefined();

      // Partial marking is the worst of the three possible behaviors: it looks like a measured
      // annotation arm while every durable edge is silently missing. Fail closed and uniform.
      const split = buildContextFrameFromBundle(darkBundle, { tuning: annotationOn, maxFrameTokens: 999_999 });
      const byId = contentBySourceId(split.retrieval.items);
      expect(byId.get("fact_old")).not.toContain("[authority:");
      expect(byId.get("mem_supersededby")).not.toContain("[authority:");
      expect(JSON.stringify(split.retrieval.items)).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("threads the retired set onto the bundle only while annotation is on, sorted", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      dataset.facts.find((fact) => fact.id === "fact_new")!.supersedes = ["fact_zzz", "fact_old"];
      const on = buildContextBundle(dataset, {
        ...baseInput,
        tuning: tuningWith({ [AUTHORITY_ANNOTATION_KNOB]: 1 })
      });
      const off = buildContextBundle(dataset, baseInput);
      expect(on.retiredSourceIds).toEqual(["fact_old", "fact_zzz"]);
      expect(off.retiredSourceIds).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("retrieval authority marker boundaries", () => {
  const tuning = tuningWith({ [AUTHORITY_ANNOTATION_KNOB]: 1 });

  it("treats invalidAt exactly at the compile instant as superseded and one ms later as live", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const frame = frameWithItems(supersessionDataset(), [
        syntheticItem("mem_expired_now", { invalidAt: NOW.toISOString() }),
        syntheticItem("mem_expires_next_ms", { invalidAt: new Date(NOW.getTime() + 1).toISOString() }),
        syntheticItem("mem_unparseable", { invalidAt: "not-a-date" })
      ], tuning);
      const byId = contentBySourceId(frame.retrieval.items);

      expect(byId.get("mem_expired_now")).toContain("[authority: superseded]");
      expect(byId.get("mem_expires_next_ms")).not.toContain("[authority:");
      expect(byId.get("mem_unparseable")).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders the confidence term at the 0.5 boundary and stays silent above it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const frame = frameWithItems(supersessionDataset(), [
        syntheticItem("mem_conf_low", { confidence: 0.5 }),
        syntheticItem("mem_conf_high", { confidence: 0.51 }),
        syntheticItem("mem_conf_low_superseded", { confidence: 0.4, supersededBy: "mem_replacement" })
      ], tuning);
      const byId = contentBySourceId(frame.retrieval.items);

      expect(byId.get("mem_conf_low")).toContain("[authority: current] (confidence 0.5)");
      expect(byId.get("mem_conf_high")).not.toContain("[authority:");
      expect(byId.get("mem_conf_low_superseded")).toContain("[authority: superseded] (confidence 0.4)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves supersession from a supersededBy string with no durable retired-set entry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const frame = frameWithItems(supersessionDataset(), [
        syntheticItem("mem_superseded_by", { supersededBy: "mem_replacement" }),
        syntheticItem("mem_superseded_by_non_string", { supersededBy: 42 }),
        syntheticItem("mem_plain")
      ], tuning);
      const byId = contentBySourceId(frame.retrieval.items);

      expect(byId.get("mem_superseded_by")).toBe("mem_superseded_by body [authority: superseded]");
      expect(byId.get("mem_superseded_by_non_string")).toBe("mem_superseded_by_non_string body");
      expect(byId.get("mem_plain")).toBe("mem_plain body");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keys supersession on sourceId, never on the synthetic item id", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      // The retired set holds "fact_old"; an item whose synthetic id happens to be the retired id
      // but whose sourceId is not must NOT be marked, and vice versa.
      const decoy: RetrievalItem = { ...syntheticItem("mem_live"), id: "fact_old" };
      const real: RetrievalItem = { ...syntheticItem("fact_old"), id: "item_synthetic_hash" };
      const byId = contentBySourceId(frameWithItems(dataset, [decoy, real], tuning).retrieval.items);

      expect(byId.get("mem_live")).not.toContain("[authority:");
      expect(byId.get("fact_old")).toContain("[authority: superseded]");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a non-empty authority label when the row carries one and is not superseded", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const byId = contentBySourceId(frameWithItems(supersessionDataset(), [
        syntheticItem("mem_tiered", { authority: "tier-1" }),
        syntheticItem("mem_blank_label", { authority: "" })
      ], tuning).retrieval.items);

      expect(byId.get("mem_tiered")).toBe("mem_tiered body [authority: tier-1]");
      expect(byId.get("mem_blank_label")).toBe("mem_blank_label body");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never reattaches body text to quarantined passive skill evidence", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = supersessionDataset();
      const skill = dataset.skills[0]!;
      const skillItem: RetrievalItem = {
        ...syntheticItem(skill.id, { supersededBy: "skill_replacement" }),
        sourceKind: "skills"
      };
      const frame = frameWithItems(dataset, [skillItem], tuning);
      const rendered = frame.retrieval.items.find((item) => item.sourceId === skill.id);

      expect(rendered?.content).toBe("");
      expect(JSON.stringify(rendered)).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });
});
