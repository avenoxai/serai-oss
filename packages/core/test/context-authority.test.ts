import { describe, expect, it, vi } from "vitest";
import { buildContextBundle, buildContextFrame } from "../src/context.js";
import { createDemoDataset } from "../src/fixtures.js";
import { DEFAULT_TUNING } from "../src/tuning/index.js";
import type { HubTuning } from "../src/tuning/index.js";
import type { ContextFrameInclude, FactRecord, HubDataset } from "../src/types.js";

const NOW = new Date("2026-07-11T10:00:00.000Z");

function authorityTuning(enabled: number): HubTuning {
  const knob = DEFAULT_TUNING.knobs["retrieval.authorityContextEnabled"]!;
  return {
    tuningVersion: `${DEFAULT_TUNING.tuningVersion}+context-authority.${enabled}`,
    knobs: {
      ...DEFAULT_TUNING.knobs,
      "retrieval.authorityContextEnabled": { ...knob, value: enabled }
    }
  };
}

function authorityDataset(): HubDataset {
  const dataset = createDemoDataset();
  dataset.facts.push(
    {
      id: "fact_authority_old",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "deployment",
      entityId: "authority-target",
      predicate: "endpoint",
      value: "Use the prior endpoint",
      source: "human",
      confidence: 0.4,
      createdAt: NOW.toISOString()
    },
    {
      id: "fact_authority_new",
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      scope: "project",
      entityType: "deployment",
      entityId: "authority-target",
      predicate: "endpoint",
      value: "Use the current endpoint",
      source: "human",
      confidence: 1,
      supersedes: ["fact_authority_old"],
      createdAt: NOW.toISOString()
    }
  );
  dataset.documents.push({
    id: "doc_authority",
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    contextSourceId: "ctx_prd",
    sourceUri: "memory://authority-document",
    path: "docs/authority.md",
    title: "Authority runbook",
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: "rev_authority",
    currentVersion: 1,
    contentHash: "authority_document_hash",
    metadata: { authority: "tier-1", confidence: 0.5 },
    createdBy: "agent_codex",
    updatedBy: "agent_codex",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString()
  });
  return dataset;
}

const baseInput = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const,
  task: "deployment authority target endpoint",
  forceRefresh: true,
  include: ["documents", "memories", "facts"] as ContextFrameInclude[],
  maxFrameTokens: 999_999
};

describe("authority annotations in context assembly", () => {
  it("annotates bundle records and renders authority plus confidence markers in frame text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const tuning = authorityTuning(1);
      const bundle = buildContextBundle(dataset, { ...baseInput, tuning });
      const oldFact = bundle.facts.find((fact) => fact.id === "fact_authority_old") as
        | (FactRecord & { authorityStatus?: string })
        | undefined;
      expect(oldFact?.authorityStatus).toBe("superseded");
      const authorityDocument = bundle.documents.find((document) => document.id === "doc_authority") as
        | (typeof bundle.documents[number] & { authorityLabel?: string })
        | undefined;
      expect(authorityDocument?.authorityLabel).toBe("tier-1");

      const frame = buildContextFrame(dataset, { ...baseInput, tuning });
      const renderedOldFact = frame.included?.facts?.find((fact) => fact.id === "fact_authority_old");
      expect(renderedOldFact?.value).toContain("[authority: superseded]");
      expect(renderedOldFact?.value).toContain("(confidence 0.4)");
      const renderedDocument = frame.included?.documents?.find((document) => document.id === "doc_authority");
      expect(renderedDocument?.title).toContain("[authority: tier-1]");
      expect(renderedDocument?.title).toContain("(confidence 0.5)");
      expect(JSON.stringify(frame)).toContain("[authority: superseded]");
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors document supersededBy metadata over its authority tier label", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const document = dataset.documents.find((item) => item.id === "doc_authority")!;
      document.metadata = {
        ...document.metadata,
        supersededBy: "doc_replacement"
      };
      const frame = buildContextFrame(dataset, { ...baseInput, tuning: authorityTuning(1) });
      const renderedDocument = frame.included?.documents?.find((item) => item.id === "doc_authority");
      expect(renderedDocument?.title).toContain("[authority: superseded]");
      expect(renderedDocument?.title).not.toContain("[authority: tier-1]");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps knob-off frame text byte-identical to the default path", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const incumbent = JSON.stringify(buildContextFrame(dataset, baseInput));
      const explicitOff = JSON.stringify(buildContextFrame(dataset, { ...baseInput, tuning: authorityTuning(0) }));
      expect(explicitOff).toBe(incumbent);
      expect(explicitOff).not.toContain("authorityStatus");
      expect(explicitOff).not.toContain("[authority:");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not change no-query collection selection or ordering", () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const dataset = authorityDataset();
      const input = {
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex" as const,
        forceRefresh: true
      };
      const off = buildContextBundle(dataset, { ...input, tuning: authorityTuning(0) });
      const on = buildContextBundle(dataset, { ...input, tuning: authorityTuning(1) });
      expect(on.documents.map((item) => item.id)).toEqual(off.documents.map((item) => item.id));
      expect(on.memories.map((item) => item.id)).toEqual(off.memories.map((item) => item.id));
      expect(on.facts.map((item) => item.id)).toEqual(off.facts.map((item) => item.id));
    } finally {
      vi.useRealTimers();
    }
  });
});
