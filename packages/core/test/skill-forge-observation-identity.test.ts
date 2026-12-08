import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createSkillForgeObservation } from "../src/skill-forge.js";
import { SKILL_FORGE_OBSERVATION_IDENTITY_INDEX } from "../src/supabase/repositories/skills.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HubDataset, SkillForgeObservation } from "../src/types.js";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_ID = "00000000-0000-4000-8000-000000000003";
const ACTOR_ID = "00000000-0000-4000-8000-000000000004";
const SESSION_ID = "00000000-0000-4000-8000-000000000005";
const RECEIPT_ONE = "00000000-0000-4000-8000-0000000000a1";
const RECEIPT_TWO = "00000000-0000-4000-8000-0000000000a2";
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

const here = dirname(fileURLToPath(import.meta.url));
const migrationPath = join(
  here,
  "..",
  "..",
  "..",
  "supabase",
  "migrations",
  "20260825120100_skill_forge_observation_identity.sql"
);

// ---------------------------------------------------------------------------------------------
// A Supabase fake that models the ONE thing this change adds to the database: the identity index.
// The store, the enqueue chain, the merge and the heal are all the real code; only the network
// boundary is replaced, and that boundary now enforces uniqueness the way Postgres does —
// including NULLS DISTINCT on session_id, which is why a session-less row never collides.
// ---------------------------------------------------------------------------------------------

interface UpsertCall {
  table: string;
  row: Record<string, unknown>;
}

function identityKey(row: Record<string, unknown>): string | null {
  const session = row.session_id;
  // NULLS DISTINCT: a NULL member makes the whole key non-comparable, exactly as in Postgres.
  if (session === null || session === undefined) return null;
  return [
    row.workspace_id,
    row.actor_id,
    session,
    row.event_name,
    row.workflow_fingerprint,
    row.correction_hash ?? "",
    row.project_id ?? NIL_UUID
  ].join("|");
}

interface FakeBackend {
  store: SupabaseHubStore;
  upsertsFor: (table: string) => UpsertCall[];
  observationRows: () => Record<string, unknown>[];
  seedObservationRow: (row: Record<string, unknown>) => void;
  blindObservationReads: (count: number) => void;
  failNextObservationUpsert: (error: { code: string; message: string }) => void;
}

function createStore(seed: HubDataset): FakeBackend {
  const upserts: UpsertCall[] = [];
  const rows = new Map<string, Record<string, unknown>>();
  const sessions = new Map<string, Record<string, unknown>>();
  const deliveries = new Map<string, { hash: string; observationId: string }>();
  let blindReads = 0;
  let forcedError: { code: string; message: string } | undefined;

  function projection(row: Record<string, unknown>): Record<string, unknown> {
    const { version: _version, observed_at: _observedAt, ...canonicalRow } = row;
    const canonical = JSON.stringify(canonicalRow);
    const revision = [...deliveries.values()].filter((delivery) => delivery.observationId === String(row.id)).length;
    return {
      canonical_id: row.id,
      projectionCodec: "postgres-jsonb-text.v1",
      projectionCanonical: canonical,
      projectionDigest: createHash("sha256").update(canonical).digest("hex"),
      projectionOrder: { scheme: "accepted-delivery-cardinality.v1", revision: String(revision) }
    };
  }

  function makeBuilder(table: string) {
    const predicates: ((row: Record<string, unknown>) => boolean)[] = [];
    const orders: { column: string; ascending: boolean }[] = [];
    let rowLimit = Number.POSITIVE_INFINITY;
    let single = false;

    const matchingObservationRows = () => {
      if (blindReads > 0) {
        blindReads -= 1;
        return [];
      }
      const matched = [...rows.values()].filter((row) => predicates.every((predicate) => predicate(row)));
      for (const { column, ascending } of [...orders].reverse()) {
        matched.sort((left, right) => {
          const comparison = String(left[column] ?? "").localeCompare(String(right[column] ?? ""));
          return ascending ? comparison : -comparison;
        });
      }
      return matched.slice(0, rowLimit);
    };

    const result = () => {
      if (table === "workspaces") {
        const row = { id: WORKSPACE_ID, owner_id: OWNER_ID, slug: "demo" };
        return { data: single ? row : [row], error: null };
      }
      if (table === "projects") {
        const row = { id: PROJECT_ID, owner_id: OWNER_ID, slug: "serai" };
        return { data: single ? row : [row], error: null };
      }
      if (table === "skill_forge_observations") {
        const matched = matchingObservationRows();
        return { data: single ? matched[0] ?? null : matched, error: null };
      }
      if (table === "sessions") {
        const matched = [...sessions.values()].filter((row) => predicates.every((predicate) => predicate(row)));
        return { data: single ? matched[0] ?? null : matched, error: null };
      }
      return { data: single ? null : [], error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (column: string, value: unknown) => {
        predicates.push((row) => String(row[column] ?? "") === String(value));
        return builder;
      },
      is: (column: string, value: unknown) => {
        predicates.push((row) => (row[column] ?? null) === value);
        return builder;
      },
      not: () => builder,
      or: () => builder,
      order: (column: string, options?: { ascending?: boolean }) => {
        orders.push({ column, ascending: options?.ascending !== false });
        return builder;
      },
      limit: (count: number) => {
        rowLimit = count;
        return builder;
      },
      maybeSingle: () => {
        single = true;
        return builder;
      },
      upsert: (row: Record<string, unknown>) => {
        upserts.push({ table, row });
        if (table === "sessions") {
          sessions.set(String(row.id), { ...row });
          return Promise.resolve({ error: null });
        }
        if (table !== "skill_forge_observations") return Promise.resolve({ error: null });
        if (forcedError) {
          const error = forcedError;
          forcedError = undefined;
          return Promise.resolve({ error });
        }
        const id = String(row.id);
        const key = identityKey(row);
        if (key !== null) {
          for (const [otherId, other] of rows) {
            if (otherId === id) continue;
            if (identityKey(other) !== key) continue;
            return Promise.resolve({
              error: {
                code: "23505",
                message: `duplicate key value violates unique constraint "${SKILL_FORGE_OBSERVATION_IDENTITY_INDEX}"`
              }
            });
          }
        }
        rows.set(id, { ...row });
        return Promise.resolve({ error: null });
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(onFulfilled, onRejected)
    };
    return builder;
  }

  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "service_role_test_key_not_a_real_secret",
    client: {
      from: (table: string) => makeBuilder(table),
      rpc: async (name: string, args: { p_request?: Record<string, unknown> }) => {
        if (name !== "merge_skill_forge_observation_atomic") return { data: null, error: { code: "PGRST202", message: "function not found" } };
        if (forcedError) {
          const error = forcedError;
          forcedError = undefined;
          return { data: null, error };
        }
        const request = args.p_request!;
        const sourceId = String(request.source_observation_id);
        const requestHash = JSON.stringify(request);
        const deliveryKey = `${request.workspace_id}:${request.actor_id}:${sourceId}`;
        const replay = deliveries.get(deliveryKey);
        if (replay) {
          if (replay.hash !== requestHash) return { data: null, error: { code: "23505", message: "source_identity_mismatch" } };
          const canonical = rows.get(replay.observationId)!;
          return { data: { version: request.version, replayed: true, source_observation_id: sourceId, occurrenceDelta: 0, provenanceDelta: 0, ...projection(canonical) }, error: null };
        }
        const key = identityKey(request);
        const canonical = key === null ? undefined : [...rows.values()].find((row) => identityKey(row) === key);
        const row = canonical ?? {
          ...request,
          created_at: request.observed_at,
          source_observation_id: sourceId,
          metadata: { ...(request.metadata as object), occurrenceCount: 1, lastSeenAt: request.observed_at }
        };
        if (canonical) {
          if (row.session_ref == null) {
            row.session_ref = request.session_ref;
            row.session_ref_kind = request.session_ref_kind;
            row.source_observation_id = sourceId;
          }
          row.source_receipt_ids = [...new Set([...(canonical.source_receipt_ids as string[] ?? []), ...(request.source_receipt_ids as string[] ?? [])])];
          row.signal_kinds = [...new Set([...(canonical.signal_kinds as string[] ?? []), ...(request.signal_kinds as string[] ?? [])])];
          row.metadata = { ...(canonical.metadata as object), occurrenceCount: Number((canonical.metadata as { occurrenceCount?: number })?.occurrenceCount ?? 1) + 1 };
        }
        rows.set(String(row.id), row);
        upserts.push({ table: "skill_forge_observations", row: { ...row } });
        deliveries.set(deliveryKey, { hash: requestHash, observationId: String(row.id) });
        return { data: { version: request.version, replayed: false, source_observation_id: sourceId, occurrenceDelta: 1, provenanceDelta: (request.source_receipt_ids as unknown[]).length, ...projection(row) }, error: null };
      }
    } as unknown as SupabaseClient
  });

  return {
    store,
    upsertsFor: (table: string) => upserts.filter((call) => call.table === table),
    observationRows: () => [...rows.values()],
    seedObservationRow: (row) => rows.set(String(row.id), { ...row }),
    blindObservationReads: (count) => {
      blindReads = count;
    },
    failNextObservationUpsert: (error) => {
      forcedError = error;
    }
  };
}

function observation(overrides: Partial<SkillForgeObservation> = {}): SkillForgeObservation {
  return {
    ...createSkillForgeObservation({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      sessionId: SESSION_ID,
      surface: "codex",
      eventName: "PostToolUse",
      task: "canonicalize forge observations",
      summary: "canonicalize forge observations",
      signalKinds: ["tool-sequence"],
      sourceReceiptIds: [RECEIPT_ONE]
    }),
    id: "00000000-0000-4000-8000-0000000000b1",
    createdAt: "2026-08-25T00:00:00.000Z",
    ...overrides
  };
}

/** The durable row the identity index would already be protecting when this writer arrives. */
function durableRowFor(source: SkillForgeObservation, overrides: Record<string, unknown> = {}) {
  return {
    id: "00000000-0000-4000-8000-0000000000c1",
    workspace_id: WORKSPACE_ID,
    project_id: PROJECT_ID,
    owner_id: OWNER_ID,
    scope: "project",
    actor_id: ACTOR_ID,
    session_id: SESSION_ID,
    surface: source.surface,
    event_name: source.eventName,
    workflow_fingerprint: source.workflowFingerprint,
    correction_hash: source.correctionHash ?? null,
    summary: source.summary,
    signal_kinds: source.signalKinds,
    source_receipt_ids: [RECEIPT_TWO],
    embedding: null,
    metadata: {},
    created_at: "2026-08-24T00:00:00.000Z",
    ...overrides
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-25T00:00:00.000Z"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("skill_forge_observations identity migration", () => {
  const sql = readFileSync(migrationPath, "utf8");
  const compact = sql.replace(/\s+/g, " ");
  const indexHeader = `create unique index if not exists ${SKILL_FORGE_OBSERVATION_IDENTITY_INDEX} on public.skill_forge_observations (`;
  const indexBody = () => {
    const start = compact.indexOf(indexHeader);
    const tail = compact.slice(start);
    return tail.slice(0, tail.indexOf(");") + 2);
  };

  it("creates the unique identity index the repository names", () => {
    expect(compact).toContain(indexHeader);
  });

  it.each([
    ["workspace_id", "workspace_id,"],
    ["actor_id", "actor_id,"],
    ["session_id", "session_id,"],
    ["event_name", "event_name,"],
    ["workflow_fingerprint", "workflow_fingerprint,"],
    ["correction_hash", "(coalesce(correction_hash, '')),"],
    ["project_id", "(coalesce(project_id, '00000000-0000-0000-0000-000000000000'::uuid))"]
  ])("keys the index on the %s member of the ingest identity predicate", (_member, fragment) => {
    expect(indexBody()).toContain(fragment);
  });

  // NULL is not a value in a unique index. correction_hash is NULL on every live row, so a raw
  // tuple would enforce literally nothing; session_id must stay raw for the opposite reason.
  it("coalesces only the identity members whose NULL means 'absent', never session_id", () => {
    expect(indexBody()).not.toContain("coalesce(session_id");
    expect(indexBody().match(/coalesce\(/g) ?? []).toHaveLength(2);
  });

  // A plain `create unique index` over 63,947 duplicate rows fails outright. Order is the fix.
  it("deletes the duplicate rows before it builds the index", () => {
    expect(compact.indexOf("delete from public.skill_forge_observations"))
      .toBeLessThan(compact.indexOf(indexHeader));
  });

  // Supabase runs each migration inside one transaction, where CREATE INDEX CONCURRENTLY is
  // prohibited. Pinning its absence keeps a later edit from producing a migration that cannot apply.
  it("builds the index without CONCURRENTLY, which this transport cannot run", () => {
    expect(compact).not.toMatch(/create\s+(unique\s+)?index\s+concurrently/i);
  });

  it("keeps the newest row per identity so the survivor is the row the writer would fold into", () => {
    expect(compact).toContain("order by o.created_at desc, o.id desc");
    expect(compact).not.toContain("order by o.created_at asc");
  });

  // Provenance is unioned into the survivor, never discarded, and every eviction is counted.
  it.each(["source_receipt_ids =", "signal_kinds =", "occurrenceCount", "sourceReceiptIdsDropped"])(
    "folds %s into the surviving row rather than dropping it",
    (fragment) => {
      expect(compact).toContain(fragment);
    }
  );

  it("repoints dependent cluster evidence before the losing rows are deleted", () => {
    expect(compact.indexOf("update public.skill_forge_clusters"))
      .toBeLessThan(compact.indexOf("delete from public.skill_forge_observations"));
  });
});

describe("persistSkillForgeObservation identity conflict healing", () => {
  // Fails before this change: the losing insert threw
  // `skill_forge_observations upsert failed: duplicate key value violates unique constraint ...`
  // out of flush(), because the writer had no answer for a rejected insert. It could not fail
  // before the index existed either — that is the point: the window was structurally unenforceable.
  it("folds a lost insert race into the durable winner instead of throwing", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);
    const incoming = observation();
    backend.seedObservationRow(durableRowFor(incoming));
    // Both writers miss the read; only one insert can win.
    backend.blindObservationReads(1);

    backend.store.appendSkillForgeObservation(incoming);
    await expect(backend.store.flush()).resolves.toBeDefined();

    const rows = backend.observationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe("00000000-0000-4000-8000-0000000000c1");
    expect(rows[0]!.source_receipt_ids).toEqual(expect.arrayContaining([RECEIPT_ONE, RECEIPT_TWO]));
    expect((rows[0]!.metadata as { occurrenceCount?: number }).occurrenceCount).toBe(2);
  });

  // The hydrated-corpus path writes without probing. Its window can still miss a durable row, and
  // that miss must escalate into the same heal rather than surfacing as a persistence failure.
  it("escalates a conflict on the non-probing path into a merge", async () => {
    const dataset = createDemoDataset();
    const incoming = observation();
    // A non-empty corpus with an unrelated row: corpusUnhydrated is false, so the persist call runs
    // with dedupeAgainstStoredCorpus unset, and the in-memory coalesce cannot match.
    dataset.skillForgeObservations = [observation({
      id: "00000000-0000-4000-8000-0000000000d1",
      workflowFingerprint: "unrelated-workflow-fingerprint"
    })];
    const backend = createStore(dataset);
    backend.seedObservationRow(durableRowFor(incoming));

    backend.store.appendSkillForgeObservation(incoming);
    await expect(backend.store.flush()).resolves.toBeDefined();

    const rows = backend.observationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe("00000000-0000-4000-8000-0000000000c1");
    expect(rows[0]!.source_receipt_ids).toEqual(expect.arrayContaining([RECEIPT_ONE, RECEIPT_TWO]));
  });

  // The canonical row wins every non-identity column; only provenance is unioned. Merging the
  // summary instead would let a later emission silently rewrite recorded evidence, and taking the
  // incoming row wholesale is the "later write always wins" clobber the merge exists to prevent.
  it("keeps the winner's non-identity columns and unions only its provenance", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);
    const incoming = observation({ signalKinds: ["error-recovery"] });
    backend.seedObservationRow(durableRowFor(incoming, {
      summary: "the durable summary that must survive",
      signal_kinds: ["tool-sequence"]
    }));
    backend.blindObservationReads(1);

    backend.store.appendSkillForgeObservation(incoming);
    await backend.store.flush();

    const rows = backend.observationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.summary).toBe("the durable summary that must survive");
    expect(rows[0]!.signal_kinds).toEqual(expect.arrayContaining(["tool-sequence", "error-recovery"]));
  });

  // A repeat that arrives without a vector must not null the survivor's indexed one.
  it("never nulls the winner's embedding when the repeat arrives without one", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);
    const incoming = observation({
      eventName: "Stop",
      embedding: undefined,
      embeddingProvenance: undefined,
      mintInputHash: undefined
    });
    // pgvector round-trips as its text form, which is what the durable row actually holds.
    const vector = JSON.stringify(new Array(1536).fill(0).map((_, index) => (index === 7 ? 1 : 0)));
    backend.seedObservationRow(durableRowFor(incoming, { embedding: vector }));
    backend.blindObservationReads(1);

    backend.store.appendSkillForgeObservation(incoming);
    await backend.store.flush();

    const rows = backend.observationRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.embedding).toBe(vector);
  });

  // Only a conflict on THAT index is a lost race. Anything else is an integrity failure and must
  // keep reaching the operator instead of being healed into silence.
  it("propagates a uniqueness failure that is not the identity index", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);
    backend.failNextObservationUpsert({
      code: "23505",
      message: 'duplicate key value violates unique constraint "skill_forge_observations_pkey"'
    });

    backend.store.appendSkillForgeObservation(observation());

    await expect(backend.store.flush()).rejects.toThrow(/skill_forge_observations_pkey/);
  });

  // session_id NULL is not evidence of a shared session, so those rows stay separate. This is the
  // deliberate hole in the index, and it must stay a hole rather than start collapsing evidence.
  it("writes separate rows for two session-less emissions of one fingerprint", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);

    backend.store.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000e1",
      sessionId: undefined,
      sourceReceiptIds: [RECEIPT_ONE]
    }));
    backend.store.appendSkillForgeObservation(observation({
      id: "00000000-0000-4000-8000-0000000000e2",
      sessionId: undefined,
      createdAt: "2026-08-25T00:05:00.000Z",
      sourceReceiptIds: [RECEIPT_TWO]
    }));
    await expect(backend.store.flush()).resolves.toBeDefined();

    const rows = backend.observationRows();
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.session_id === null)).toBe(true);
  });

  it("retains opaque producer bytes and a scoped durable session identity", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);
    const incoming = observation({
      id: "00000000-0000-4000-8000-0000000000e4",
      sessionId: "session_claude_not_a_uuid",
      sourceReceiptIds: [RECEIPT_TWO]
    });
    // The row an earlier process already wrote for the same fingerprint. Its session id was equally
    // unstorable, so it landed as NULL.
    backend.seedObservationRow(durableRowFor(incoming, {
      id: "00000000-0000-4000-8000-0000000000e3",
      session_id: null,
      source_receipt_ids: [RECEIPT_ONE]
    }));

    backend.store.appendSkillForgeObservation(incoming);
    await expect(backend.store.flush()).resolves.toBeDefined();

    const rows = backend.observationRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      session_ref: "session_claude_not_a_uuid",
      session_ref_kind: "opaque",
      session_id: expect.stringMatching(/^[0-9a-f-]{36}$/)
    });
  });

  // An emission owing no new receipt id skips the verify read, and an unwinnable conflict must
  // still terminate: a write path may never spin on contention.
  it("terminates on a bounded number of writes when every insert loses the race", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);
    const incoming = observation({ sourceReceiptIds: [] });
    backend.seedObservationRow(durableRowFor(incoming, { source_receipt_ids: [] }));
    // Every read misses, so every pass tries a fresh insert and every insert is rejected.
    backend.blindObservationReads(10);

    backend.store.appendSkillForgeObservation(incoming);
    await expect(backend.store.flush()).resolves.toBeDefined();

    expect(backend.observationRows()).toHaveLength(1);
    expect(backend.upsertsFor("skill_forge_observations").length).toBeLessThanOrEqual(2);
  });

  // Empty input: no receipts, no signal kinds, no stored row. One insert, no heal, no spin.
  it("writes one row and never probes twice for a first-of-its-kind observation", async () => {
    const dataset = createDemoDataset();
    dataset.skillForgeObservations = [];
    const backend = createStore(dataset);

    backend.store.appendSkillForgeObservation(observation({ sourceReceiptIds: [], signalKinds: [] }));
    await expect(backend.store.flush()).resolves.toBeDefined();

    expect(backend.observationRows()).toHaveLength(1);
    expect(backend.upsertsFor("skill_forge_observations")).toHaveLength(1);
  });
});
