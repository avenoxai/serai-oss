import { describe, expect, it, vi } from "vitest";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import { persistDelegationMessage } from "../src/supabase/repositories/delegation.js";
import { durableSkillCanonicalKey } from "../src/supabase/repositories/skills.js";
import { persistTriggerRegistration } from "../src/supabase/repositories/triggers.js";
import { slugifySkillName } from "../src/skills.js";
import type { DelegationMessage, SkillCandidate, TriggerRegistration } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_WORKSPACE_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ROW_ID = "00000000-0000-4000-8000-000000000004";

describe("durableSkillCanonicalKey", () => {
  it.each(["Simple Skill", "two---spaces", "İş", "Größe", " a "])(
    "keeps the frozen ASCII slugifier result for %j",
    (name) => {
      const legacyInlineSlug = String(name).trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      const skill = { workspaceId: "workspace", name } as SkillCandidate;
      expect(durableSkillCanonicalKey(skill)).toBe(`workspace:global:${legacyInlineSlug}`);
      expect(durableSkillCanonicalKey(skill)).toBe(`workspace:global:${slugifySkillName(name)}`);
    }
  );

  it("preserves a supplied durable canonical key without re-slugging it", () => {
    expect(durableSkillCanonicalKey({
      workspaceId: "workspace",
      projectId: "project",
      name: "Changed name",
      canonicalKey: "frozen:key"
    } as SkillCandidate)).toBe("frozen:key");
  });
});

describe("persistTriggerRegistration", () => {
  function registration(): TriggerRegistration {
    return {
      id: ROW_ID,
      workspaceId: WORKSPACE_ID,
      ownerId: OWNER_ID,
      scope: "global",
      name: "build-finished",
      displayName: "Build finished",
      surface: "web",
      kind: "app-event",
      managedBy: "ui",
      status: "active",
      sourceProvider: "test",
      sourceEvent: "build.finished",
      manualOverrideEnabled: false,
      safeConfig: {},
      createdAt: "2026-10-07T00:00:00.000Z",
      updatedAt: "2026-10-07T00:00:00.000Z"
    } as TriggerRegistration;
  }

  it("performs the keyed read and allows an absent id before upsert", async () => {
    const upsert = vi.fn();
    const selectRows = vi.fn(async (_table, _columns, build) => {
      const query = { eq: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis() };
      build(query);
      expect(query.eq).toHaveBeenCalledWith("id", ROW_ID);
      expect(query.limit).toHaveBeenCalledWith(1);
      return [];
    });
    const ctx = {
      resolveScope: vi.fn(async () => ({ workspaceId: WORKSPACE_ID, projectId: null, ownerId: OWNER_ID })),
      selectRows,
      upsert,
      resolveAlias: (value: string) => value
    } as unknown as SupabaseStoreContext;

    await persistTriggerRegistration(ctx, registration());

    expect(selectRows).toHaveBeenCalledWith("trigger_registrations", "id, workspace_id", expect.any(Function));
    expect(upsert).toHaveBeenCalledOnce();
  });

  it("allows an idempotent write in the same workspace", async () => {
    const upsert = vi.fn();
    const ctx = {
      resolveScope: vi.fn(async () => ({ workspaceId: WORKSPACE_ID, projectId: null, ownerId: OWNER_ID })),
      selectRows: vi.fn(async () => [{ id: ROW_ID, workspace_id: WORKSPACE_ID }]),
      upsert,
      resolveAlias: (value: string) => value
    } as unknown as SupabaseStoreContext;

    await persistTriggerRegistration(ctx, registration());
    expect(upsert).toHaveBeenCalledOnce();
  });

  it("refuses an id bound to another workspace before writing, with the static sentence", async () => {
    const upsert = vi.fn();
    const ctx = {
      resolveScope: vi.fn(async () => ({ workspaceId: WORKSPACE_ID, projectId: null, ownerId: OWNER_ID })),
      selectRows: vi.fn(async () => [{ id: ROW_ID, workspace_id: OTHER_WORKSPACE_ID }]),
      upsert,
      resolveAlias: (value: string) => value
    } as unknown as SupabaseStoreContext;

    await expect(persistTriggerRegistration(ctx, registration())).rejects.toThrow(
      /^Trigger registration 00000000-0000-4000-8000-000000000004 cannot be written: its id is already bound to a different workspace\.$/
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it("does not write when the keyed read throws", async () => {
    const upsert = vi.fn();
    const ctx = {
      resolveScope: vi.fn(async () => ({ workspaceId: WORKSPACE_ID, projectId: null, ownerId: OWNER_ID })),
      selectRows: vi.fn(async () => { throw new Error("read unavailable"); }),
      upsert,
      resolveAlias: (value: string) => value
    } as unknown as SupabaseStoreContext;
    await expect(persistTriggerRegistration(ctx, registration())).rejects.toThrow(/^read unavailable$/);
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe("persistDelegationMessage", () => {
  it("scopes a resolution update by both id and workspace", async () => {
    const eq = vi.fn();
    const builder = {
      eq,
      or: vi.fn(),
      select: vi.fn()
    };
    eq.mockReturnValue(builder);
    builder.or.mockReturnValue(builder);
    builder.select.mockResolvedValue({ data: [{ id: ROW_ID }], error: null });
    const ctx = {
      resolveScope: vi.fn(async () => ({ workspaceId: WORKSPACE_ID, projectId: null, ownerId: OWNER_ID })),
      resolveAlias: (value: string) => value,
      recordStoreWrite: vi.fn(),
      client: { from: vi.fn(() => ({ update: vi.fn(() => builder) })) }
    } as unknown as SupabaseStoreContext;
    const message = {
      id: ROW_ID,
      workspaceId: WORKSPACE_ID,
      scope: "global",
      taskId: ROW_ID,
      runId: ROW_ID,
      kind: "question",
      status: "answered",
      body: "Choose",
      options: [],
      answer: "yes",
      resolution: "answered",
      safeBody: {},
      createdAt: "2026-10-07T00:00:00.000Z",
      updatedAt: "2026-10-07T00:00:00.000Z"
    } as DelegationMessage;

    await persistDelegationMessage(ctx, message);

    expect(eq.mock.calls).toEqual([
      ["id", ROW_ID],
      ["workspace_id", WORKSPACE_ID]
    ]);
  });
});
