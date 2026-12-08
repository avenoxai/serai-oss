import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  skillImprovementWorkItemId,
  type SkillImprovementWorkItemKind,
  type SkillImprovementWorkItemRecommendation
} from "../src/skill-gardener.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore, JsonlHubStore } from "../src/store.js";
import {
  mapSkillImprovementRow,
  persistSkillImprovement
} from "../src/supabase/repositories/skills.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const SKILL_ID = "33333333-3333-4333-8333-333333333333";

function workItem(
  kind: SkillImprovementWorkItemKind,
  overrides: Partial<SkillImprovementWorkItemRecommendation> = {}
): SkillImprovementWorkItemRecommendation {
  return {
    id: skillImprovementWorkItemId(SKILL_ID, kind),
    workspaceId: WORKSPACE_ID,
    projectId: PROJECT_ID,
    scope: "project",
    skillId: SKILL_ID,
    skillName: "work-item-test",
    sources: [{ kind: "curation", detail: `${kind} evidence` }],
    verdict: null,
    status: "open",
    createdAt: "2026-08-14T12:00:00.000Z",
    updatedAt: "2026-08-14T12:00:00.000Z",
    kind,
    owner: kind === "re-embed" ? "hub-auto" : "delegate",
    evidenceHash: `evidence-${kind}`,
    donePredicate: { kind: "receipt-exists", toolName: "hub_test" },
    ttlExpiresAt: "2026-08-21T12:00:00.000Z",
    metadata: { source: "reconciler" },
    ...overrides
  };
}

describe("skill improvement work-item identity and in-memory parity", () => {
  it("derives identity from skill and kind, never refreshed evidence", () => {
    const first = workItem("redescribe", { evidenceHash: "evidence-a" });
    const refreshed = workItem("redescribe", { evidenceHash: "evidence-b" });
    const otherKind = workItem("re-embed");

    expect(first.id).toBe(refreshed.id);
    expect(first.id).toBe(skillImprovementWorkItemId(SKILL_ID, "redescribe"));
    expect(first.id).not.toBe(otherKind.id);
    expect(first.id).not.toContain("evidence-a");
  });

  it("upserts one logical item while allowing another open kind for the same skill", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const redescribe = workItem("redescribe");
    const reembed = workItem("re-embed");
    const refreshed: SkillImprovementWorkItemRecommendation = {
      ...redescribe,
      evidenceHash: "refreshed-evidence",
      updatedAt: "2026-08-14T13:00:00.000Z"
    };

    store.appendSkillImprovement(redescribe);
    store.appendSkillImprovement(reembed);
    store.appendSkillImprovement(refreshed);

    const rows = store.snapshot().skillImprovements.filter((item) => item.skillId === SKILL_ID);
    expect(rows).toHaveLength(2);
    expect((rows.find((item) => item.id === redescribe.id) as SkillImprovementWorkItemRecommendation).evidenceHash)
      .toBe("refreshed-evidence");
  });

  it("rejects a second open id for the same workspace, skill, and kind", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    store.appendSkillImprovement(workItem("redescribe"));

    expect(() => store.appendSkillImprovement(workItem("redescribe", { id: "duplicate-logical-item" })))
      .toThrow(/skill_improvements_open_skill_kind_idx conflict/);
  });

  it("preserves the legacy null-kind uniqueness rule", () => {
    const store = new InMemoryHubStore(createDemoDataset());
    const legacy = workItem("redescribe", { id: "legacy-a", kind: undefined });
    store.appendSkillImprovement(legacy);

    expect(() => store.appendSkillImprovement({ ...legacy, id: "legacy-b" }))
      .toThrow(/kind legacy/);
  });
});

describe("skill improvement open-row uniqueness is scoped to the write path", () => {
  // A JSONL log written before the uniqueness guard existed can legally hold two open rows for one
  // (workspace, skill, kind). Folding those through the write-path guard would turn a historical
  // duplicate into a store BOOT failure, so replay must tolerate them while writes still reject.
  function writeJournal(filePath: string, records: SkillImprovementWorkItemRecommendation[]): void {
    writeFileSync(
      filePath,
      records.map((record) => `${JSON.stringify({ type: "skill_improvement", record })}\n`).join("")
    );
  }

  it("boots an event-sourced store whose journal holds two open rows for one skill", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-improvement-replay-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      // `kind: undefined` is dropped by JSON.stringify, so both lines land in the `legacy` bucket
      // of the natural key — exactly the pair a pre-guard log can hold.
      const historical = [
        workItem("redescribe", { id: "historical-open-a", kind: undefined, status: "open" }),
        workItem("redescribe", {
          id: "historical-open-b",
          kind: undefined,
          status: "in-progress",
          updatedAt: "2026-08-14T12:30:00.000Z"
        })
      ];
      writeJournal(filePath, historical);

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);
      const rows = replayed.snapshot().skillImprovements.filter((item) => item.skillId === SKILL_ID);

      expect(rows.map((item) => item.id).sort()).toEqual(["historical-open-a", "historical-open-b"]);
      expect(rows.map((item) => item.status).sort()).toEqual(["in-progress", "open"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("still rejects a new duplicate open write against a replayed conflicting journal", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-improvement-replay-write-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      writeJournal(filePath, [
        workItem("redescribe", { id: "historical-open-a", kind: undefined }),
        workItem("redescribe", { id: "historical-open-b", kind: undefined })
      ]);

      const replayed = new JsonlHubStore(createDemoDataset(), filePath);

      expect(() =>
        replayed.appendSkillImprovement(workItem("redescribe", { id: "fresh-write", kind: undefined }))
      ).toThrow(/skill_improvements_open_skill_kind_idx conflict/);
      expect(replayed.snapshot().skillImprovements.filter((item) => item.skillId === SKILL_ID))
        .toHaveLength(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("replays a same-id journal pair as a last-wins upsert rather than a duplicate row", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-skill-improvement-replay-upsert-"));
    const filePath = join(tempDir, "events.jsonl");
    try {
      const first = workItem("redescribe", { evidenceHash: "evidence-a" });
      writeJournal(filePath, [
        first,
        { ...first, evidenceHash: "evidence-b", updatedAt: "2026-08-14T13:00:00.000Z" }
      ]);

      const rows = new JsonlHubStore(createDemoDataset(), filePath)
        .snapshot()
        .skillImprovements.filter((item) => item.skillId === SKILL_ID);

      expect(rows).toHaveLength(1);
      expect((rows[0] as SkillImprovementWorkItemRecommendation).evidenceHash).toBe("evidence-b");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("skill improvement work-item Supabase mapper parity", () => {
  it("hydrates every additive work-item field", () => {
    expect(mapSkillImprovementRow({
      id: "44444444-4444-4444-8444-444444444444",
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      scope: "project",
      skill_id: SKILL_ID,
      cluster_id: null,
      cluster_revision: null,
      recommended_action: null,
      skill_name: "work-item-test",
      sources: [],
      verdict: null,
      status: "open",
      kind: "redescribe",
      owner_kind: "delegate",
      evidence_hash: "evidence-1",
      done_predicate: { kind: "receipt-exists" },
      ttl_expires_at: "2026-08-21T12:00:00.000Z",
      escalated_at: "2026-08-22T12:00:00.000Z",
      metadata: { source: "reconciler" },
      created_at: "2026-08-14T12:00:00.000Z",
      updated_at: "2026-08-14T12:00:00.000Z"
    })).toMatchObject({
      kind: "redescribe",
      owner: "delegate",
      evidenceHash: "evidence-1",
      donePredicate: { kind: "receipt-exists" },
      ttlExpiresAt: "2026-08-21T12:00:00.000Z",
      escalatedAt: "2026-08-22T12:00:00.000Z",
      metadata: { source: "reconciler" }
    });
  });

  it("persists every additive field with evidence hash as row data", async () => {
    const writes: Array<{ table: string; row: Record<string, unknown> }> = [];
    const ctx = {
      resolveScope: async () => ({
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        ownerId: "55555555-5555-4555-8555-555555555555",
        scope: "project" as const
      }),
      resolveAlias: (value: string) => value,
      upsert: async (table: string, row: Record<string, unknown>) => {
        writes.push({ table, row });
      }
    } as unknown as SupabaseStoreContext;

    await persistSkillImprovement(ctx, workItem("redescribe"));

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      table: "skill_improvements",
      row: {
        kind: "redescribe",
        owner_kind: "delegate",
        evidence_hash: "evidence-redescribe",
        done_predicate: { kind: "receipt-exists", toolName: "hub_test" },
        ttl_expires_at: "2026-08-21T12:00:00.000Z",
        escalated_at: null,
        metadata: { source: "reconciler" }
      }
    });
  });
});
