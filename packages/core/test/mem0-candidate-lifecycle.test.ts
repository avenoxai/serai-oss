import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import {
  confirmMemoryOffload,
  createMem0OffloadCandidate,
  measureMemoryOffloadCandidateAging,
  measureMemoryOffloadCandidateConversion,
  resolveMemoryProviderContext
} from "../src/mem0.js";

const NOW = new Date("2026-07-16T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

describe("mem0 candidate lifecycle diagnostics", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks offload results non-recallable, ages pending candidates, and measures confirmation conversion", () => {
    const dataset = createDemoDataset();
    dataset.memoryOffloadCandidates = [];

    vi.setSystemTime(new Date(NOW.getTime() - 10 * DAY_MS));
    const older = createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.decision",
      subject: "retrieval feedback",
      content: "Negative retrieval feedback is bounded and recency decayed."
    });
    expect(older.nonRecallableUntilConfirmed).toBe(true);
    dataset.memoryOffloadCandidates.push(older.candidate);

    vi.setSystemTime(new Date(NOW.getTime() - 2 * DAY_MS));
    const confirmed = createMem0OffloadCandidate({
      dataset,
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      namespace: "project.decision",
      subject: "live memory reservation",
      content: "Live external memory receives one bounded retrieval reservation."
    });
    dataset.memoryOffloadCandidates.push(confirmed.candidate);
    confirmMemoryOffload(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      candidateId: confirmed.candidate.id,
      providerAck: {
        eventId: "evt_lifecycle",
        status: "succeeded",
        providerStatus: "SUCCEEDED",
        externalMemoryIds: ["mem_lifecycle"],
        attempts: 1
      }
    });

    vi.setSystemTime(NOW);
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
    expect(measureMemoryOffloadCandidateAging(dataset, { ...scope, now: new Date() })).toEqual({
      count: 1,
      oldestAgeMs: 10 * DAY_MS
    });
    expect(measureMemoryOffloadCandidateConversion(dataset, scope)).toEqual({
      totalCount: 2,
      confirmedCount: 1,
      conversionRate: 0.5
    });

    const context = resolveMemoryProviderContext(dataset, { ...scope, surface: "codex", now: new Date() });
    expect(context.agedCandidates).toEqual({ count: 1, oldestAgeMs: 10 * DAY_MS });
    expect(context.candidateConversion).toEqual({ totalCount: 2, confirmedCount: 1, conversionRate: 0.5 });
  });

  it("reports an honest empty shape and counts invalid-timestamp candidates without fabricating an age", () => {
    const dataset = createDemoDataset();
    dataset.memoryOffloadCandidates = [];
    const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };

    expect(measureMemoryOffloadCandidateAging(dataset, scope)).toEqual({ count: 0, oldestAgeMs: null });
    expect(measureMemoryOffloadCandidateConversion(dataset, scope)).toEqual({
      totalCount: 0,
      confirmedCount: 0,
      conversionRate: 0
    });

    const invalid = createMem0OffloadCandidate({
      dataset,
      ...scope,
      namespace: "project.fact",
      subject: "invalid timestamp fixture",
      content: "The pending row remains counted even when its timestamp cannot be aged."
    }).candidate;
    invalid.createdAt = "not-a-date";
    dataset.memoryOffloadCandidates.push(invalid);
    expect(measureMemoryOffloadCandidateAging(dataset, scope)).toEqual({ count: 1, oldestAgeMs: null });
  });
});
