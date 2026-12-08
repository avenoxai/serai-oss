import { describe, expect, it, vi } from "vitest";
import { createSkillCandidate } from "../src/skills.js";
import { persistSkill } from "../src/supabase/repositories/skills.js";

const loserId = "10000000-0000-4000-8000-000000000001";
const winnerId = "10000000-0000-4000-8000-000000000002";

function candidate() {
  return createSkillCandidate({
    id: loserId,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    name: "Concurrent Canonical Skill",
    description: "losing proposal",
    triggerReason: "same workflow",
    draftContent: "# Losing proposal"
  });
}

function durableWinner(skill: ReturnType<typeof candidate>) {
  return {
    id: winnerId,
    workspace_id: "20000000-0000-4000-8000-000000000001",
    project_id: "30000000-0000-4000-8000-000000000001",
    scope: "project",
    session_id: null,
    actor_id: "40000000-0000-4000-8000-000000000001",
    name: skill.name,
    description: "durable winner",
    trigger_reason: skill.triggerReason,
    canonical_key: skill.canonicalKey,
    status: "active",
    origin: skill.origin,
    source_receipt_ids: [],
    evidence: {},
    metadata: {},
    draft_manifest: {},
    draft_content: "# Durable winner",
    embedding: null,
    embedding_metadata: {},
    duplicate_of: null,
    model_provider: null,
    model_name: null,
    draft_prompt_hash: null,
    validation_result: {},
    created_at: skill.createdAt,
    updated_at: skill.updatedAt
  };
}

function contextFor(skill: ReturnType<typeof candidate>, reads: Array<Array<Record<string, unknown>>>) {
  const idAliases = new Map<string, string>();
  const selectRows = vi.fn(async () => reads.shift() ?? []);
  const upsert = vi.fn(async () => {
    throw new Error("skill_candidates upsert failed: 23505 duplicate key violates unique constraint skill_candidates_live_canonical_key_unique_idx");
  });
  return {
    context: {
      dataset: { skills: [skill] },
      idAliases,
      resolveActorRefs: async () => ({
        workspaceId: "20000000-0000-4000-8000-000000000001",
        projectId: "30000000-0000-4000-8000-000000000001",
        ownerId: "50000000-0000-4000-8000-000000000001",
        actorId: "40000000-0000-4000-8000-000000000001"
      }),
      resolveScope: async () => { throw new Error("actor refs expected"); },
      selectRows,
      upsert,
      resolveAlias: (id: string) => idAliases.get(id) ?? id
    },
    idAliases,
    selectRows,
    upsert
  };
}

describe("skill candidate canonical-key convergence", () => {
  it("adopts a winner that became durable after the stale pre-write lookup", async () => {
    const skill = candidate();
    const winner = durableWinner(skill);
    const { context, idAliases, selectRows, upsert } = contextFor(skill, [[], [winner]]);

    await persistSkill(context as never, skill);

    expect(selectRows).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledOnce();
    expect(idAliases.get(loserId)).toBe(winnerId);
    expect(skill).toMatchObject({ id: winnerId, description: "durable winner", draftContent: "# Durable winner" });
    expect(context.dataset.skills).toEqual([skill]);
  });

  it("short-circuits before write when the durable winner is already visible", async () => {
    const skill = candidate();
    const winner = durableWinner(skill);
    const { context, upsert } = contextFor(skill, [[winner]]);

    await persistSkill(context as never, skill);

    expect(upsert).not.toHaveBeenCalled();
    expect(skill.id).toBe(winnerId);
  });
});
