import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { mergeMem0SearchHits } from "../src/mem0.js";
import { clearRetrievalCache, retrieveForContext } from "../src/retrieval.js";
import type { MemoryRecord } from "../src/types.js";

const NOW = new Date("2026-07-16T12:00:00.000Z");

function memory(id: string, subject: string, content: string): MemoryRecord {
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    namespace: "retrieval.dedup",
    subject,
    content,
    source: "human",
    confidence: 1,
    createdAt: NOW.toISOString()
  };
}

describe("retrieval near-dedup and live-memory reservation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    clearRetrievalCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one canonical representative for same-subject near-duplicates and records suppressed ids", () => {
    const dataset = createDemoDataset();
    const first = memory(
      "memory_near_dup_first",
      "blue tunnel deployment",
      "Deploy alpha through the blue tunnel after verifying health and readiness status."
    );
    const second = memory(
      "memory_near_dup_second",
      first.subject,
      "Deploy alpha through the blue tunnel after carefully verifying health and readiness status."
    );
    const distinct = memory(
      "memory_same_subject_distinct",
      first.subject,
      "Rollback ownership belongs to the release captain and requires a signed incident note."
    );
    dataset.memories.push(first, second, distinct);

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "deploy alpha blue tunnel health readiness",
      budget: { tier: "custom", maxItems: 40, maxTokens: 8_000, perSourceSoftCap: 1, budgetMode: "content" },
      forceRefresh: true
    }, NOW);
    const sourceIds = new Set(result.items.map((item) => item.sourceId));
    const nearPairSelected = [first.id, second.id].filter((id) => sourceIds.has(id));
    const nearDedup = result.receipt.metadata?.nearDedup as {
      suppressedIds: string[];
      suppressions: Array<{ canonicalSourceId: string; suppressedSourceId: string; similarity: number }>;
    };

    expect(nearPairSelected).toHaveLength(1);
    expect(nearDedup.suppressedIds).toHaveLength(1);
    expect([first.id, second.id]).toContain(nearDedup.suppressedIds[0]);
    expect(nearDedup.suppressions[0]?.canonicalSourceId).toBe(nearPairSelected[0]);
    expect(nearDedup.suppressions[0]?.similarity).toBeGreaterThanOrEqual(0.88);
    expect(sourceIds).toContain(distinct.id);
  });

  it("reserves one live mem0 slot and records when it displaces a stronger local result", () => {
    const dataset = createDemoDataset();
    dataset.memories = [];
    const locals = [
      memory(
        "memory_local_strongest",
        "production deploy health",
        "Deploy production health endpoint readiness checklist before every production release."
      ),
      memory(
        "memory_local_second",
        "production deploy verification",
        "Production deploy readiness checklist verifies the health endpoint before release."
      )
    ];
    dataset.memories.push(...locals);
    const [external] = mergeMem0SearchHits(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      now: NOW.toISOString(),
      hits: [{
        id: "reservation_probe",
        memory: "Deploy checklist reminder.",
        score: 0.9,
        metadata: {
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          namespace: "mem0.recall",
          subject: "external deploy reminder"
        }
      }]
    });
    expect(external).toBeDefined();

    const result = retrieveForContext(dataset, {
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      surface: "codex",
      taskHint: "deploy production health endpoint readiness checklist",
      budget: { tier: "custom", maxItems: 2, maxTokens: 2_000, perSourceSoftCap: 1, budgetMode: "content" },
      forceRefresh: true
    }, NOW);
    const sourceIds = result.items.map((item) => item.sourceId);
    const reservation = result.receipt.metadata?.liveMemoryReservation as {
      size: number;
      applied: boolean;
      selectedExternalId?: string;
      displacements: Array<{
        reservedExternalId: string;
        displacedLocalId: string;
        externalScore: number;
        displacedScore: number;
      }>;
    };

    expect(reservation.size).toBe(1);
    expect(reservation.applied).toBe(true);
    expect(reservation.selectedExternalId).toBe(external!.id);
    expect(sourceIds).toContain(external!.id);
    expect(reservation.displacements).toHaveLength(1);
    const [displacement] = reservation.displacements;
    expect(locals.map((item) => item.id)).toContain(displacement?.displacedLocalId);
    expect(sourceIds).not.toContain(displacement?.displacedLocalId);
    expect(displacement?.displacedScore).toBeGreaterThan(displacement!.externalScore);
  });
});
