import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrame } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { applyTuningOverrides, DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubDataset, MemoryRecord } from "../src/types.js";

const NOW = "2026-08-08T12:00:00.000Z";
const input = {
  workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex",
  surface: "codex" as const, task: "ledger checksum window", forceRefresh: true,
  include: ["memories", "facts"] as const,
  maxFrameTokens: 99_999
};
const candidate = applyTuningOverrides(DEFAULT_TUNING, {
  "retrieval.requirePositiveEvidenceEnabled": 1,
  "retrieval.explicitSupersessionDropEnabled": 1,
  "retrieval.authorityAnnotationEnabled": 1
}, 1);

function memory(id: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, workspaceId: "ws_demo", projectId: "proj_serai", scope: "project",
    namespace: "ledger", subject: "checksum window", content,
    source: "human", confidence: 1, createdAt: NOW, ...extra
  };
}

function fixture(): HubDataset {
  const dataset = createDemoDataset();
  dataset.memories = [
    memory("window_old", "ledger checksum window is fifteen minutes"),
    memory("window_new", "ledger checksum window is forty-five minutes", { supersedes: ["window_old"] })
  ];
  dataset.facts = [
    { id: "fact_old", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", entityType: "ledger", entityId: "checksum", predicate: "window", value: "ledger checksum window is ten minutes", source: "human", confidence: 1, createdAt: NOW },
    { id: "fact_new", workspaceId: "ws_demo", projectId: "proj_serai", scope: "project", entityType: "ledger", entityId: "checksum", predicate: "window", value: "ledger checksum window is twenty minutes", source: "human", confidence: 1, createdAt: NOW, supersedes: ["fact_old"] }
  ];
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  return dataset;
}

afterEach(() => vi.useRealTimers());

describe("context admission parity", () => {
  it("does not reintroduce explicitly retired memories or facts through include[]", () => {
    const dataset = fixture();
    const before = structuredClone(dataset);
    const frame = buildContextFrame(dataset, { ...input, include: [...input.include], tuning: candidate });
    expect(frame.retrieval.items.map(item => item.sourceId)).not.toContain("window_old");
    expect(frame.retrieval.items.map(item => item.sourceId)).not.toContain("fact_old");
    expect(frame.included?.memories?.map(item => item.id)).toEqual(["window_new"]);
    expect(frame.included?.facts?.map(item => item.id)).toEqual(["fact_new"]);
    expect(JSON.stringify(frame)).not.toContain("fifteen minutes");
    expect(JSON.stringify(frame)).not.toContain("ten minutes");
    expect(frame.hydrationHints).toContain("Current-context selection withheld 2 explicitly superseded sources; use targeted history reads for prior values.");
    expect(dataset).toEqual(before);
    const bundle = buildContextBundle(dataset, { ...input, include: [...input.include], tuning: candidate });
    expect(bundle.memories.map(item => item.id)).toEqual(["window_new"]);
    expect(bundle.facts.map(item => item.id)).toEqual(["fact_new"]);
  });

  it("preserves the historical collection when the supersession gate is off", () => {
    const frame = buildContextFrame(fixture(), { ...input, include: [...input.include] });
    expect(frame.included?.memories?.map(item => item.id).sort()).toEqual(["window_new", "window_old"]);
    expect(frame.included?.facts?.map(item => item.id).sort()).toEqual(["fact_new", "fact_old"]);
  });

  it("retains unretired contradictory evidence rather than guessing a current side", () => {
    const dataset = fixture();
    dataset.memories[1]!.supersedes = undefined;
    const frame = buildContextFrame(dataset, { ...input, include: [...input.include], tuning: candidate });
    expect(frame.retrieval.items.map(item => item.sourceId)).toEqual(expect.arrayContaining(["window_new", "window_old"]));
    expect(frame.included?.memories?.map(item => item.id).sort()).toEqual(["window_new", "window_old"]);
  });

  it("does not let an unavailable or out-of-project superseder hide a visible source", () => {
    const dataset = fixture();
    dataset.memories[1]!.projectId = "proj_elsewhere";
    dataset.memories[0]!.supersedes = ["missing_memory"];
    const frame = buildContextFrame(dataset, { ...input, include: [...input.include], tuning: candidate });
    expect(frame.included?.memories?.map(item => item.id)).toEqual(["window_old"]);
  });

  it("withholds both sides of mutual supersession across both projections", () => {
    const dataset = fixture();
    dataset.memories[0]!.supersedes = ["window_new"];
    const frame = buildContextFrame(dataset, { ...input, include: [...input.include], tuning: candidate });
    expect(frame.included?.memories).toEqual([]);
    expect(frame.retrieval.items.map(item => item.sourceId)).not.toContain("window_old");
    expect(frame.retrieval.items.map(item => item.sourceId)).not.toContain("window_new");
    expect(JSON.stringify(frame)).not.toContain("fifteen minutes");
    expect(JSON.stringify(frame)).not.toContain("forty-five minutes");
  });

  it("explains admitted evidence and carries recorded memory origin without granting authority", () => {
    const frame = buildContextFrame(fixture(), { ...input, include: [...input.include], tuning: candidate });
    const current = frame.retrieval.items.find(item => item.sourceId === "window_new");
    expect(current?.metadata).toMatchObject({ source: "human", match: "lexical" });
    expect(frame.retrieval.items.every(item => typeof item.metadata?.match === "string")).toBe(true);
  });
});
