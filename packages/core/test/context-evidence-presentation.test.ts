import { describe, expect, it, vi } from "vitest";
import {
  buildContextBundle,
  buildContextFrameFromBundle,
  HUB_CONTEXT_EVIDENCE_HEADER
} from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { retrieveForContext } from "../src/retrieval.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { RetrievalItem } from "../src/types.js";

const NOW = new Date("2026-07-18T12:00:00.000Z");

function evidenceTuning(enabled: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["frame.evidencePresentationEnabled"]!;
  return {
    tuningVersion: DEFAULT_TUNING.tuningVersion,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "frame.evidencePresentationEnabled": { ...knob, value: enabled }
    }
  };
}

describe("context-v5 evidence presentation", () => {
  it("renders the exact header and provenance suffix snapshot with calibrated bands", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = createDemoDataset();
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        task: "evidence presentation probe",
        forceRefresh: true
      };
      const base = retrieveForContext(dataset, input, NOW);
      // asOf is cleared deliberately: these ids are synthetic and unresolvable, and the invariant
      // under test is that an item with NO recoverable date renders "n/a". The real template
      // carries its record's own date, which would otherwise mask the branch entirely.
      const template = { ...base.items[0]!, asOf: undefined };
      const items: RetrievalItem[] = [
        { ...template, id: "item_high", sourceKind: "docs", sourceId: "doc_high", scopePath: "docs/high.md", content: "high evidence", semanticSimilarity: 0.6, citationId: "citation_high" },
        { ...template, id: "item_medium", sourceKind: "receipts", sourceId: "receipt_medium", scopePath: "receipts/medium", content: "medium evidence", semanticSimilarity: 0.35, citationId: "citation_medium" },
        { ...template, id: "item_low", sourceKind: "memories", sourceId: "memory_low", scopePath: "memory/low", content: "low evidence", semanticSimilarity: 0.34, citationId: "citation_low" },
        { ...template, id: "item_na", sourceKind: "tools", sourceId: "tool_na", scopePath: "tools/na", content: "unscored evidence", semanticSimilarity: undefined, citationId: "citation_na" }
      ];
      const retrieval = {
        ...base,
        items,
        citations: [],
        receipt: { ...base.receipt, itemIds: items.map((item) => item.id), citationIds: [] },
        summary: {
          ...base.summary,
          sourceCounts: { docs: 1, receipts: 1, memories: 1, tools: 1 }
        }
      };
      const tuning = evidenceTuning(1);
      const bundle = buildContextBundle(dataset, { ...input, tuning }, { retrieval });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });

      expect(frame.retrieval.header).toBe(HUB_CONTEXT_EVIDENCE_HEADER);
      // Unresolvable synthetic ids render "as of n/a" — unknown age must never be
      // presented as the compile date (that would mark unknown-age data maximally fresh).
      expect(frame.retrieval.items.map((item) => item.content)).toMatchInlineSnapshot(`
        [
          "high evidence (source: docs/docs/high.md · as of n/a · high)",
          "medium evidence (source: receipts/receipt_medium · scope receipts/medium · as of n/a · medium)",
          "low evidence (source: memories/memory_low · scope memory/low · as of n/a · low)",
          "unscored evidence (source: tools/tool_na · scope tools/na · as of n/a · n/a)",
        ]
      `);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves as-of from each real source branch and treats NaN similarity as n/a", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = createDemoDataset();
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        task: "evidence as-of branch probe",
        forceRefresh: true
      };
      const base = retrieveForContext(dataset, input, NOW);
      // asOf cleared so the BUNDLE-LOOKUP fallback branches are the ones exercised here; the
      // item-carried date short-circuits ahead of them and is covered in its own suite.
      const template = { ...base.items[0]!, asOf: undefined };
      // The demo dataset ships no documents; the docs branch shares isoDate mechanics
      // with the branches below, so coverage rides on memory/receipt/metadata/NaN.
      const memory = dataset.memories.find((candidate) => candidate.createdAt)!;
      const receipt = dataset.receipts.find((candidate) => candidate.completedAt ?? candidate.startedAt)!;
      const iso = (value: string) => new Date(Date.parse(value)).toISOString().slice(0, 10);
      const items: RetrievalItem[] = [
        { ...template, id: "item_memory", sourceKind: "memories", sourceId: memory.id, scopePath: "memories/real", content: "memory branch", semanticSimilarity: 0.7, citationId: "c_mem", metadata: undefined },
        { ...template, id: "item_receipt", sourceKind: "receipts", sourceId: receipt.id, scopePath: "receipts/real", content: "receipt branch", semanticSimilarity: 0.7, citationId: "c_rec", metadata: undefined },
        { ...template, id: "item_meta", sourceKind: "tools", sourceId: "tool_meta", scopePath: "tools/meta", content: "metadata branch", semanticSimilarity: 0.7, citationId: "c_meta", metadata: { validAt: "2026-01-05T09:00:00.000Z" } },
        { ...template, id: "item_nan", sourceKind: "tools", sourceId: "tool_nan", scopePath: "tools/nan", content: "nan branch", semanticSimilarity: Number.NaN, citationId: "c_nan", metadata: undefined }
      ];
      const retrieval = {
        ...base,
        items,
        citations: [],
        receipt: { ...base.receipt, itemIds: items.map((item) => item.id), citationIds: [] },
        summary: { ...base.summary, sourceCounts: { memories: 1, receipts: 1, tools: 2 } }
      };
      const tuning = evidenceTuning(1);
      const bundle = buildContextBundle(dataset, { ...input, tuning }, { retrieval });
      const frame = buildContextFrameFromBundle(bundle, { tuning, maxFrameTokens: 999_999 });
      const byId = new Map(frame.retrieval.items.map((item) => [item.id, item.content]));

      expect(byId.get("item_memory")).toContain(`as of ${iso(memory.validAt ?? memory.createdAt)}`);
      expect(byId.get("item_receipt")).toContain(`as of ${iso(receipt.completedAt ?? receipt.startedAt!)}`);
      expect(byId.get("item_meta")).toContain("as of 2026-01-05");
      expect(byId.get("item_nan")).toContain("· n/a)");
      expect(byId.get("item_nan")).toContain("as of n/a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps frame rendering byte-identical while evidence presentation is off", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = createDemoDataset();
      const bundle = buildContextBundle(dataset, {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        task: "evidence presentation off pin",
        forceRefresh: true
      });
      const incumbent = buildContextFrameFromBundle(bundle, { tuning: DEFAULT_TUNING });
      const explicitOff = buildContextFrameFromBundle(bundle, { tuning: evidenceTuning(0) });

      expect(JSON.stringify(explicitOff)).toBe(JSON.stringify(incumbent));
      expect(explicitOff.retrieval.header).toBeUndefined();
      expect(JSON.stringify(explicitOff)).not.toContain("source: ");
    } finally {
      vi.useRealTimers();
    }
  });
});
