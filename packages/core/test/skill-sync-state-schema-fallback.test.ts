import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
import {
  SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET,
  SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET,
  mapSkillSyncStateRow,
  persistSkillSyncState,
  upsertSkillSyncState,
  preferredSkillSyncContentSha,
  skillSyncStateStatusForSchema
} from "../src/supabase/repositories/skills.js";
import {
  shouldAttemptSchemaCapability,
  markSchemaCapability,
  resetSchemaCapabilities,
  schemaCapabilityState
} from "../src/supabase/schema-capabilities.js";
import type { SkillSyncState } from "../src/types.js";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const INSTALL = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-09-12T12:00:00.000Z";

interface RecordedWrite {
  table: string;
  row: DbRecord;
  onConflict?: string;
}

/**
 * A `SupabaseStoreContext` stub with a scripted `upsert`. The repository functions reach the
 * database only through `ctx.upsert`, and the real one rewraps every PostgREST failure as
 * `new Error("<table> upsert failed: <message>")` — which is why the classifier is message-based.
 */
function stubContext(fail: (attempt: number, write: RecordedWrite) => string | undefined): {
  ctx: SupabaseStoreContext;
  writes: RecordedWrite[];
} {
  const writes: RecordedWrite[] = [];
  const ctx = {
    client: {} as unknown as SupabaseClient,
    resolveScope: async () => ({ workspaceId: WORKSPACE, projectId: PROJECT, ownerId: OWNER }),
    resolveAlias: (id: string) => id,
    recordStoreWrite: () => undefined,
    dataset: { skillSyncStates: [] as SkillSyncState[] },
    enqueue: (task: () => Promise<void>) => { void task; },
    upsert: async (table: string, row: DbRecord, onConflict?: string) => {
      const write = { table, row: structuredClone(row), onConflict };
      writes.push(write);
      const message = fail(writes.length, write);
      if (message) throw new Error(`${table} upsert failed: ${message}`);
    }
  } as unknown as SupabaseStoreContext;
  return { ctx, writes };
}

function syncState(overrides: Partial<SkillSyncState> = {}): SkillSyncState {
  return {
    id: "55555555-5555-4555-8555-555555555555",
    workspaceId: WORKSPACE,
    projectId: PROJECT,
    scope: "project",
    surface: "claude-code",
    rootPath: "/Users/a/.agents/skills",
    slug: "deployment-verification",
    contentSha: "sha-v1",
    lastSyncedAt: NOW,
    status: "synced",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

const MISSING_ENROLLMENT_COLUMN =
  "Could not find the 'enrollment_id' column of 'skill_sync_state' in the schema cache";
const MISSING_DIGEST_COLUMN = 'column "content_sha_v2" of relation "skill_sync_state" does not exist';
const REJECTED_STATUS =
  'new row for relation "skill_sync_state" violates check constraint "skill_sync_state_status_check"';
const LEGACY_INDEX_COLLISION =
  'duplicate key value violates unique constraint "skill_sync_state_surface_root_slug_idx"';

beforeEach(() => {
  resetSchemaCapabilities();
});

afterEach(() => {
  resetSchemaCapabilities();
});

describe("persistSkillSyncState — per-install key", () => {
  it("writes enrollment_id on the install conflict target when the caller supplies an install", async () => {
    const { ctx, writes } = stubContext(() => undefined);
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL }));

    expect(writes).toHaveLength(1);
    expect(writes[0]!.table).toBe("skill_sync_state");
    expect(writes[0]!.onConflict).toBe(SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET);
    expect(writes[0]!.row.enrollment_id).toBe(INSTALL);
  });

  it("keeps today's row and conflict target when no install is supplied", async () => {
    const { ctx, writes } = stubContext(() => undefined);
    await persistSkillSyncState(ctx, syncState());

    expect(writes).toHaveLength(1);
    expect(writes[0]!.onConflict).toBe(SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET);
    expect(writes[0]!.row).not.toHaveProperty("enrollment_id");
    // The install key is never guessed: a missing install must not become a shared placeholder.
    expect(schemaCapabilityState("skill_sync_state.enrollment_id", ctx.client)).toBe("unknown");
  });

  it("refuses a malformed install id instead of silently sharing one base", async () => {
    const { ctx, writes } = stubContext(() => undefined);
    // N6: a MISSING install degrades to the shared key; a MALFORMED one must not. Dropping it
    // silently merges two installs onto one base — the exact oscillation the install key ends.
    await expect(
      persistSkillSyncState(ctx, syncState({ installId: "not-a-uuid" as SkillSyncState["installId"] }))
    ).rejects.toThrow(/malformed installId/);
    expect(writes).toHaveLength(0);
  });

  it("refuses a malformed install id at the store entry, before anything is queued", () => {
    const { ctx } = stubContext(() => undefined);
    const failure = (() => {
      try {
        upsertSkillSyncState(ctx, syncState({ installId: "" as SkillSyncState["installId"] }));
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toMatch(/malformed installId/);
  });

  it("drops the column and degrades the conflict target when the migration is unapplied", async () => {
    const { ctx, writes } = stubContext((attempt) => (attempt === 1 ? MISSING_ENROLLMENT_COLUMN : undefined));
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL }));

    expect(writes).toHaveLength(2);
    expect(writes[0]!.onConflict).toBe(SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET);
    expect(writes[1]!.onConflict).toBe(SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET);
    expect(writes[1]!.row).not.toHaveProperty("enrollment_id");
    expect(shouldAttemptSchemaCapability("skill_sync_state.enrollment_id", ctx.client)).toBe(false);
  });

  it("never attempts the wide shape again once the capability is known absent", async () => {
    const { ctx, writes } = stubContext((attempt, write) =>
      write.row.enrollment_id !== undefined && attempt === 1 ? MISSING_ENROLLMENT_COLUMN : undefined
    );
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL }));
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL, slug: "second" }));
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL, slug: "third" }));

    // 2 for the first call (wide + legacy), then exactly one legacy write per later call.
    expect(writes).toHaveLength(4);
    expect(writes.filter((write) => write.row.enrollment_id !== undefined)).toHaveLength(1);
  });

  it("converges on an OWNERLESS shared row when the retained legacy index rejects a second install", async () => {
    const { ctx, writes } = stubContext((attempt) => (attempt === 1 ? LEGACY_INDEX_COLLISION : undefined));
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL }));

    expect(writes).toHaveLength(2);
    expect(writes[0]!.onConflict).toBe(SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET);
    expect(writes[0]!.row.enrollment_id).toBe(INSTALL);
    expect(writes[1]!.onConflict).toBe(SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET);
    // The shared row is the one two installs are FORCED to share while the legacy index lives, so it
    // must stay install-agnostic — the column's own contract is "NULL means the legacy shared key".
    // Stamping this install on it makes A and B flip the owner every pass, and a reader filtering
    // its own ledger row by install then reads a synced skill as new.
    expect(writes[1]!.row).not.toHaveProperty("enrollment_id");
    // A uniqueness collision is NOT a missing column — the optional shape remains attemptable, with presence still unknown.
    expect(shouldAttemptSchemaCapability("skill_sync_state.enrollment_id", ctx.client)).toBe(true);
  });

  it("keeps the shared row ownerless for BOTH installs, so neither claims the other's base", async () => {
    const { ctx, writes } = stubContext((_attempt, write) =>
      write.onConflict === SKILL_SYNC_STATE_INSTALL_CONFLICT_TARGET ? LEGACY_INDEX_COLLISION : undefined
    );
    const OTHER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL }));
    await persistSkillSyncState(ctx, syncState({ installId: OTHER }));

    const shared = writes.filter((write) => write.onConflict === SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET);
    expect(shared).toHaveLength(2);
    for (const write of shared) expect(write.row).not.toHaveProperty("enrollment_id");
  });

  it("degrades and remembers when the install column exists but its unique index does not", async () => {
    const { ctx, writes } = stubContext((attempt) =>
      attempt === 1
        ? "there is no unique or exclusion constraint matching the ON CONFLICT specification"
        : undefined
    );
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL }));

    expect(writes).toHaveLength(2);
    expect(writes[1]!.onConflict).toBe(SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET);
    expect(writes[1]!.row).not.toHaveProperty("enrollment_id");
    // Postgres names neither the column nor the index in 42P10, so the probe cannot classify it —
    // but an install key with no index can never be a conflict target, so remember it rather than
    // paying two round trips on every later write.
    expect(shouldAttemptSchemaCapability("skill_sync_state.enrollment_id", ctx.client)).toBe(false);

    await persistSkillSyncState(ctx, syncState({ installId: INSTALL, slug: "second" }));
    expect(writes).toHaveLength(3);
    expect(writes[2]!.onConflict).toBe(SKILL_SYNC_STATE_LEGACY_CONFLICT_TARGET);
  });

  it("propagates an unrelated failure instead of degrading the key", async () => {
    const { ctx, writes } = stubContext(() => "permission denied for table skill_sync_state");
    await expect(persistSkillSyncState(ctx, syncState({ installId: INSTALL }))).rejects.toThrow(
      /permission denied for table skill_sync_state/
    );
    expect(writes).toHaveLength(1);
    expect(shouldAttemptSchemaCapability("skill_sync_state.enrollment_id", ctx.client)).toBe(true);
  });
});

describe("persistSkillSyncState — dual digest", () => {
  it("writes both digests and the merge base when the columns exist", async () => {
    const { ctx, writes } = stubContext(() => undefined);
    await persistSkillSyncState(
      ctx,
      syncState({ contentShaV2: "sha-v2", baseRevision: 4, baseSha: "sha-base", root: "~/.agents/skills" })
    );

    expect(writes[0]!.row).toMatchObject({
      content_sha: "sha-v1",
      content_sha_v2: "sha-v2",
      base_revision: 4,
      base_sha: "sha-base",
      root: "~/.agents/skills"
    });
  });

  it("omits an unset v2 field rather than nulling a base another writer recorded", async () => {
    const { ctx, writes } = stubContext(() => undefined);
    await persistSkillSyncState(ctx, syncState({ contentShaV2: "sha-v2" }));

    expect(writes[0]!.row.content_sha_v2).toBe("sha-v2");
    expect(writes[0]!.row).not.toHaveProperty("base_sha");
    expect(writes[0]!.row).not.toHaveProperty("base_revision");
    expect(writes[0]!.row).not.toHaveProperty("root");
  });

  it("falls back to the v1-only row when the dual-digest migration is unapplied", async () => {
    const { ctx, writes } = stubContext((attempt) => (attempt === 1 ? MISSING_DIGEST_COLUMN : undefined));
    await persistSkillSyncState(ctx, syncState({ contentShaV2: "sha-v2", baseSha: "sha-base" }));

    expect(writes).toHaveLength(2);
    expect(writes[1]!.row.content_sha).toBe("sha-v1");
    expect(writes[1]!.row).not.toHaveProperty("content_sha_v2");
    expect(writes[1]!.row).not.toHaveProperty("base_sha");
    expect(shouldAttemptSchemaCapability("skill_sync_state.content_sha_v2", ctx.client)).toBe(false);
    // Independent capabilities: one absent column must not degrade the install key too.
    expect(shouldAttemptSchemaCapability("skill_sync_state.enrollment_id", ctx.client)).toBe(true);
  });

  it("degrades each absent capability exactly once inside one write", async () => {
    const { ctx, writes } = stubContext((_attempt, write) => {
      if (write.row.enrollment_id !== undefined) return MISSING_ENROLLMENT_COLUMN;
      if (write.row.content_sha_v2 !== undefined) return MISSING_DIGEST_COLUMN;
      return undefined;
    });
    await persistSkillSyncState(ctx, syncState({ installId: INSTALL, contentShaV2: "sha-v2" }));

    expect(writes).toHaveLength(3);
    expect(writes[2]!.row).not.toHaveProperty("enrollment_id");
    expect(writes[2]!.row).not.toHaveProperty("content_sha_v2");
    expect(writes[2]!.row.content_sha).toBe("sha-v1");
  });
});

describe("persistSkillSyncState — retired-local status", () => {
  it("writes retired-local while the widened CHECK is still unprobed", async () => {
    const { ctx, writes } = stubContext(() => undefined);
    await persistSkillSyncState(ctx, syncState({ status: "retired-local" }));
    expect(writes[0]!.row.status).toBe("retired-local");
  });

  it("records a local deletion as conflict when the CHECK rejects it", async () => {
    const { ctx, writes } = stubContext((attempt) => (attempt === 1 ? REJECTED_STATUS : undefined));
    await persistSkillSyncState(ctx, syncState({ status: "retired-local" }));

    expect(writes).toHaveLength(2);
    expect(writes[0]!.row.status).toBe("retired-local");
    // N5: escalate to a human, never silently re-materialize a deleted skill.
    expect(writes[1]!.row.status).toBe("conflict");
    expect(shouldAttemptSchemaCapability("skill_sync_state.retired-local", ctx.client)).toBe(false);
  });

  it("leaves every other status untouched by the degradation", async () => {
    markSchemaCapability("skill_sync_state.retired-local", "absent");
    for (const status of ["synced", "local-new", "local-changed", "hub-changed", "conflict", "queued"] as const) {
      expect(skillSyncStateStatusForSchema(status)).toBe(status);
    }
    expect(skillSyncStateStatusForSchema("retired-local")).toBe("conflict");
    markSchemaCapability("skill_sync_state.retired-local", "present");
    expect(skillSyncStateStatusForSchema("retired-local")).toBe("retired-local");
  });

  it("does not degrade the status on a check violation naming a different constraint", async () => {
    const { ctx } = stubContext(
      () => 'new row for relation "skill_sync_state" violates check constraint "skill_sync_state_scope_check"'
    );
    await expect(persistSkillSyncState(ctx, syncState({ status: "retired-local" }))).rejects.toThrow(
      /skill_sync_state_scope_check/
    );
    expect(shouldAttemptSchemaCapability("skill_sync_state.retired-local", ctx.client)).toBe(true);
  });
});

describe("mapSkillSyncStateRow and preferredSkillSyncContentSha", () => {
  const baseRow: DbRecord = {
    id: "55555555-5555-4555-8555-555555555555",
    workspace_id: WORKSPACE,
    project_id: PROJECT,
    scope: "project",
    surface: "claude-code",
    root_path: "/Users/a/.agents/skills",
    slug: "deployment-verification",
    content_sha: "sha-v1",
    hub_skill_id: null,
    hub_revision: null,
    last_synced_at: NOW,
    status: "synced",
    created_at: NOW,
    updated_at: NOW
  };

  it("reads a pre-migration row without inventing the new fields", () => {
    const state = mapSkillSyncStateRow(baseRow);
    expect(state.installId).toBeUndefined();
    expect(state.contentShaV2).toBeUndefined();
    expect(state.baseRevision).toBeUndefined();
    expect(state.baseSha).toBeUndefined();
    expect(state.root).toBeUndefined();
    expect(preferredSkillSyncContentSha(state)).toBe("sha-v1");
  });

  it("reads the install and the merge base once the columns carry them", () => {
    const state = mapSkillSyncStateRow({
      ...baseRow,
      enrollment_id: INSTALL,
      content_sha_v2: "sha-v2",
      base_revision: 7,
      base_sha: "sha-base",
      root: "~/.agents/skills"
    });
    expect(state).toMatchObject({
      installId: INSTALL,
      contentShaV2: "sha-v2",
      baseRevision: 7,
      baseSha: "sha-base",
      root: "~/.agents/skills"
    });
    expect(preferredSkillSyncContentSha(state)).toBe("sha-v2");
  });

  it("treats an explicit NULL merge base as absent, not as a value", () => {
    const state = mapSkillSyncStateRow({
      ...baseRow,
      enrollment_id: null,
      content_sha_v2: null,
      base_revision: null,
      base_sha: null,
      root: null
    });
    expect(state.installId).toBeUndefined();
    expect(state.contentShaV2).toBeUndefined();
    expect(state.baseRevision).toBeUndefined();
    expect(preferredSkillSyncContentSha(state)).toBe("sha-v1");
  });

  it("round-trips retired-local through the row mapper", () => {
    expect(mapSkillSyncStateRow({ ...baseRow, status: "retired-local" }).status).toBe("retired-local");
  });
});
