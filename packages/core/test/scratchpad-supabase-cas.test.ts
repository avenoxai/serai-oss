import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import {
  ScratchpadMetadataRepairRequiredError,
  ScratchpadSupabaseRpcError,
  createDemoDataset,
  intakeScratchpadNote,
  type ScratchpadIntakeRequest
} from "../src/index.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { SupabaseStoreContext } from "../src/supabase/context.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";

const WORKSPACE_ID = "10000000-0000-4000-8000-000000000001";
const PROJECT_ID = "20000000-0000-4000-8000-000000000001";
const OWNER_ID = "30000000-0000-4000-8000-000000000001";
const ACTOR_ID = "40000000-0000-4000-8000-000000000001";
const NOTE_ID = "50000000-0000-4000-8000-000000000001";
const CANONICAL_ID = "50000000-0000-4000-8000-000000000002";
const OCCURRENCE_ID = "60000000-0000-4000-8000-000000000001";
const CREATED_AT = "2026-07-24T10:00:00.000Z";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const FAKE_SECRET = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";

type RpcError = {
  message: string;
  code?: string;
};

type RpcResult = {
  data: unknown;
  error: RpcError | null;
};

type Rpc = (name: string, args: Record<string, unknown>) => Promise<RpcResult>;

function freshDataset() {
  const dataset = createDemoDataset();
  dataset.scratchpadNotes = [];
  dataset.scratchpadNoteOccurrences = [];
  return dataset;
}

function request(overrides: Partial<ScratchpadIntakeRequest["record"]> = {}): ScratchpadIntakeRequest {
  return {
    record: {
      id: NOTE_ID,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      ownerId: OWNER_ID,
      scope: "project",
      createdBy: ACTOR_ID,
      surface: "codex",
      runtimeFamily: "coding-agent",
      kind: "bug",
      area: "scratchpad",
      severity: "medium",
      status: "open",
      title: "Supabase CAS candidate",
      body: "Exercise the duplicate metadata CAS boundary.",
      sourceReceiptIds: [],
      labels: ["security"],
      metadata: { candidate: true },
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      ...overrides
    },
    contentKey: "content-key-cas",
    normalizationVersion: 1,
    occurrence: {
      id: OCCURRENCE_ID,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      noteId: NOTE_ID,
      occurrenceKey: "occurrence-key-cas",
      actorId: ACTOR_ID,
      surface: "codex",
      createdAt: CREATED_AT
    }
  };
}

function canonicalRow(
  args: Record<string, unknown>,
  overrides: DbRecord = {}
): DbRecord {
  const note = args.p_note as DbRecord;
  const occurrence = args.p_occurrence as DbRecord;
  return {
    ...note,
    content_key: args.p_content_key,
    normalization_version: args.p_normalization_version,
    labels: note.labels ?? [],
    occurrence_count: 1,
    first_seen_at: occurrence.created_at,
    last_seen_at: occurrence.created_at,
    reporter_actor_ids: [occurrence.actor_id],
    reporter_surfaces: [occurrence.surface],
    duplicate_of_id: null,
    related_note_ids: [],
    ...overrides
  };
}

function absentProbe() {
  return {
    canonical_id: null,
    metadata: null,
    metadata_sha256: null,
    metadata_octets: null,
    metadata_too_large: false
  };
}

function existingProbe(
  metadata: Record<string, unknown> | null,
  overrides: Partial<{
    canonical_id: string;
    metadata_sha256: string;
    metadata_octets: number;
    metadata_too_large: boolean;
  }> = {}
) {
  return {
    canonical_id: CANONICAL_ID,
    metadata,
    metadata_sha256: DIGEST_A,
    metadata_octets: metadata === null ? 40_000 : 64,
    metadata_too_large: metadata === null,
    ...overrides
  };
}

function contextWithRpc(rpc: Rpc) {
  const dataset = freshDataset();
  const recordStoreRead = vi.fn();
  const recordStoreWrite = vi.fn();
  const context = {
    dataset,
    client: { rpc },
    idAliases: new Map<string, string>(),
    resolveActorRefs: async (input: {
      workspaceId: string;
      projectId?: string;
      actorId: string;
    }) => ({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      ownerId: OWNER_ID,
      actorId: input.actorId
    }),
    resolveAlias: (value: string) => value,
    recordStoreRead,
    recordStoreWrite
  } as unknown as SupabaseStoreContext;
  return { context, dataset, recordStoreRead, recordStoreWrite };
}

describe("Supabase scratchpad metadata CAS repository", () => {
  it("correlates tool feedback from a scoped Supabase read before atomic intake", async () => {
    const partnerId = "50000000-0000-4000-8000-000000000003";
    const partner = {
      id: partnerId,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      scope: "project",
      created_by: ACTOR_ID,
      reporter_actor_ids: [ACTOR_ID],
      area: "tool:hub_call",
      metadata: {},
      status: "open",
      last_seen_at: "2026-07-24T09:59:00.000Z",
      updated_at: "2026-07-24T09:59:00.000Z",
      duplicate_of_id: null
    };
    let atomicNote: DbRecord | undefined;
    const rpc: Rpc = async (name, args) => {
      if (name === "scratchpad_intake_metadata_probe") return { data: [absentProbe()], error: null };
      if (name === "scratchpad_intake_atomic_v2") {
        atomicNote = args.p_note as DbRecord;
        return { data: [{ note: canonicalRow(args, { related_note_ids: atomicNote.related_note_ids }), outcome: "created" }], error: null };
      }
      throw new Error(`unexpected RPC ${name}`);
    };
    const { context, dataset } = contextWithRpc(rpc);
    const filters: Array<[string, ...unknown[]]> = [];
    const query = {
      eq(field: string, value: unknown) { filters.push(["eq", field, value]); return this; },
      in(field: string, values: unknown[]) { filters.push(["in", field, values]); return this; },
      is(field: string, value: unknown) { filters.push(["is", field, value]); return this; },
      gte(field: string, value: unknown) { filters.push(["gte", field, value]); return this; }
    };
    const selectRows = vi.fn(async (_table: string, _columns: string, build: (candidate: typeof query) => unknown) => {
      build(query);
      return [partner];
    });
    context.selectRows = selectRows as SupabaseStoreContext["selectRows"];

    const result = await intakeScratchpadNote(context, request({
      area: "tool:hub_call",
      metadata: { toolName: "hub_call" }
    }));

    expect(dataset.scratchpadNotes).toHaveLength(1);
    expect(selectRows).toHaveBeenCalledOnce();
    expect(selectRows).toHaveBeenCalledWith("scratchpad_notes", expect.stringContaining("last_seen_at"), expect.any(Function));
    expect(filters).toEqual(expect.arrayContaining([
      ["eq", "workspace_id", WORKSPACE_ID],
      ["eq", "project_id", PROJECT_ID],
      ["in", "status", ["open", "triaged"]],
      ["is", "duplicate_of_id", null],
      ["gte", "updated_at", "2026-07-24T09:50:00.000Z"]
    ]));
    expect(atomicNote?.related_note_ids).toEqual([partnerId]);
    expect(result.note.relatedNoteIds).toEqual([partnerId]);
  });

  it.each([
    ["a rejected read", () => Promise.reject(new Error("canceling statement due to statement timeout"))],
    ["a synchronous throw", () => { throw new Error("canceling statement due to statement timeout"); }]
  ])("still writes tool feedback after %s in the correlation lookup, keeping the carried relatedNoteIds", async (_label, failRead) => {
    // stack-0928: this is the only correlation read on the Supabase write path. It is advisory, so a
    // read error (for example a statement timeout on a struggling database) must not fail the
    // append-only feedback write before the CAS RPC.
    const carriedId = "50000000-0000-4000-8000-000000000004";
    const rpcNames: string[] = [];
    let atomicNote: DbRecord | undefined;
    const rpc: Rpc = async (name, args) => {
      rpcNames.push(name);
      if (name === "scratchpad_intake_metadata_probe") return { data: [absentProbe()], error: null };
      if (name === "scratchpad_intake_atomic_v2") {
        atomicNote = args.p_note as DbRecord;
        return { data: [{ note: canonicalRow(args, { related_note_ids: atomicNote.related_note_ids }), outcome: "created" }], error: null };
      }
      throw new Error(`unexpected RPC ${name}`);
    };
    const { context, dataset } = contextWithRpc(rpc);
    const selectRows = vi.fn(failRead);
    context.selectRows = selectRows as unknown as SupabaseStoreContext["selectRows"];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await intakeScratchpadNote(context, request({
        area: "tool:hub_call",
        metadata: { toolName: "hub_call" },
        relatedNoteIds: [carriedId]
      }));

      expect(selectRows).toHaveBeenCalledOnce();
      expect(rpcNames).toEqual(["scratchpad_intake_metadata_probe", "scratchpad_intake_atomic_v2"]);
      expect(atomicNote?.related_note_ids).toEqual([carriedId]);
      expect(result.outcome).toBe("created");
      expect(result.note.relatedNoteIds).toEqual([carriedId]);
      expect(dataset.scratchpadNotes).toHaveLength(1);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^\[serai\] scratchpad correlation read failed; the feedback note is written with its existing related ids\.$/)
      );
      expect(String(warn.mock.calls[0]?.[0])).not.toContain("statement timeout");
    } finally {
      warn.mockRestore();
    }
  });

  it("probes before v2 and uses an absent attestation for first-note creation", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const rpc: Rpc = async (name, args) => {
      calls.push({ name, args });
      if (name === "scratchpad_intake_metadata_probe") {
        return { data: [absentProbe()], error: null };
      }
      if (name === "scratchpad_intake_atomic_v2") {
        return {
          data: [{ note: canonicalRow(args), outcome: "created" }],
          error: null
        };
      }
      throw new Error(`unexpected RPC ${name}`);
    };
    const { context, dataset, recordStoreRead, recordStoreWrite } = contextWithRpc(rpc);
    const input = request();

    const result = await intakeScratchpadNote(context, input);

    expect(result.outcome).toBe("created");
    expect(calls.map((call) => call.name)).toEqual([
      "scratchpad_intake_metadata_probe",
      "scratchpad_intake_atomic_v2"
    ]);
    expect(calls[0]?.args).toEqual({
      p_workspace_id: WORKSPACE_ID,
      p_project_id: PROJECT_ID,
      p_content_key: input.contentKey
    });
    expect(calls[1]?.args).toMatchObject({
      p_expected_canonical_id: null,
      p_expected_metadata_sha256: null,
      p_safe_canonical_metadata: null
    });
    expect((calls[1]?.args.p_occurrence as DbRecord).occurrence_key)
      .toBe(input.occurrence.occurrenceKey);
    expect(dataset.scratchpadNotes).toEqual([result.note]);
    expect(recordStoreRead).toHaveBeenCalledWith("scratchpad_intake_metadata_probe", "rpc");
    expect(recordStoreWrite).toHaveBeenCalledWith("scratchpad_intake_atomic_v2", "rpc");
  });

  it("sanitizes bounded legacy metadata for CAS and sanitizes the RPC row before map/cache", async () => {
    const rawLegacyMetadata = {
      token: FAKE_SECRET,
      nested: { authorization: "Bearer FAKE_TEST_AUTHORIZATION_xxx" },
      safeContext: "kept"
    };
    let v2Args: Record<string, unknown> | undefined;
    const rpc: Rpc = async (name, args) => {
      if (name === "scratchpad_intake_metadata_probe") {
        return { data: [existingProbe(rawLegacyMetadata)], error: null };
      }
      v2Args = args;
      return {
        data: [{
          note: canonicalRow(args, {
            id: CANONICAL_ID,
            occurrence_count: 2,
            metadata: rawLegacyMetadata
          }),
          outcome: "aggregated"
        }],
        error: null
      };
    };
    const { context, dataset } = contextWithRpc(rpc);

    const result = await intakeScratchpadNote(context, request());

    expect(v2Args).toMatchObject({
      p_expected_canonical_id: CANONICAL_ID,
      p_expected_metadata_sha256: DIGEST_A,
      p_safe_canonical_metadata: { nested: {}, safeContext: "kept" }
    });
    expect(result.note.metadata).toEqual({ nested: {}, safeContext: "kept" });
    expect(dataset.scratchpadNotes[0]?.metadata).toEqual({ nested: {}, safeContext: "kept" });
    expect(JSON.stringify({ result, dataset, aliases: [...context.idAliases] }))
      .not.toMatch(/FAKE_TEST_TOKEN|FAKE_TEST_AUTHORIZATION/);
  });

  it("re-probes after SQLSTATE 40001 and reuses the exact occurrence object", async () => {
    let probeCalls = 0;
    const v2Args: Array<Record<string, unknown>> = [];
    const rpc: Rpc = async (name, args) => {
      if (name === "scratchpad_intake_metadata_probe") {
        probeCalls += 1;
        return {
          data: [existingProbe(
            { safeAttempt: probeCalls },
            { metadata_sha256: probeCalls === 1 ? DIGEST_A : DIGEST_B }
          )],
          error: null
        };
      }
      v2Args.push(args);
      if (v2Args.length === 1) {
        return {
          data: null,
          error: { code: "40001", message: "scratchpad canonical changed after metadata probe" }
        };
      }
      return {
        data: [{
          note: canonicalRow(args, {
            id: CANONICAL_ID,
            occurrence_count: 2,
            metadata: { safeAttempt: 2 }
          }),
          outcome: "aggregated"
        }],
        error: null
      };
    };
    const { context } = contextWithRpc(rpc);

    const result = await intakeScratchpadNote(context, request());

    expect(result.note.metadata).toEqual({ safeAttempt: 2 });
    expect(probeCalls).toBe(2);
    expect(v2Args).toHaveLength(2);
    expect(v2Args.map((args) => args.p_expected_metadata_sha256)).toEqual([
      DIGEST_A,
      DIGEST_B
    ]);
    expect(v2Args[1]?.p_occurrence).toBe(v2Args[0]?.p_occurrence);
    expect(v2Args[1]?.p_note).toBe(v2Args[0]?.p_note);
  });

  it("also re-probes when the client throws SQLSTATE 40001", async () => {
    let probeCalls = 0;
    let v2Calls = 0;
    const { context } = contextWithRpc(async (name, args) => {
      if (name === "scratchpad_intake_metadata_probe") {
        probeCalls += 1;
        return {
          data: [existingProbe(
            { safeAttempt: probeCalls },
            { metadata_sha256: probeCalls === 1 ? DIGEST_A : DIGEST_B }
          )],
          error: null
        };
      }
      v2Calls += 1;
      if (v2Calls === 1) {
        throw Object.assign(
          new Error("scratchpad canonical changed after metadata probe"),
          { code: "40001" }
        );
      }
      return {
        data: [{
          note: canonicalRow(args, {
            id: CANONICAL_ID,
            occurrence_count: 2,
            metadata: { safeAttempt: 2 }
          }),
          outcome: "aggregated"
        }],
        error: null
      };
    });

    const result = await intakeScratchpadNote(context, request());

    expect(result.note.metadata).toEqual({ safeAttempt: 2 });
    expect(probeCalls).toBe(2);
    expect(v2Calls).toBe(2);
  });

  it("does not retry a thrown non-40001 v2 failure", async () => {
    let probeCalls = 0;
    let v2Calls = 0;
    const { context } = contextWithRpc(async (name) => {
      if (name === "scratchpad_intake_metadata_probe") {
        probeCalls += 1;
        return { data: [absentProbe()], error: null };
      }
      v2Calls += 1;
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    });

    const failure = await intakeScratchpadNote(context, request()).catch((error) => error);

    expect(failure).toMatchObject({
      code: "42501",
      rpc: "scratchpad_intake_atomic_v2",
      attempts: 1
    });
    expect(probeCalls).toBe(1);
    expect(v2Calls).toBe(1);
  });

  it("stops after three 40001 attempts and preserves the SQLSTATE", async () => {
    let probeCalls = 0;
    let v2Calls = 0;
    const rpc: Rpc = async (name) => {
      if (name === "scratchpad_intake_metadata_probe") {
        probeCalls += 1;
        return { data: [existingProbe({ safe: true })], error: null };
      }
      v2Calls += 1;
      return {
        data: null,
        error: { code: "40001", message: "scratchpad canonical changed after metadata probe" }
      };
    };
    const { context, dataset } = contextWithRpc(rpc);

    const failure = await intakeScratchpadNote(context, request()).catch((error) => error);

    expect(failure).toBeInstanceOf(ScratchpadSupabaseRpcError);
    expect(failure).toMatchObject({
      code: "40001",
      rpc: "scratchpad_intake_atomic_v2",
      attempts: 3
    });
    expect(probeCalls).toBe(3);
    expect(v2Calls).toBe(3);
    expect(dataset.scratchpadNotes).toEqual([]);
    expect(context.idAliases.size).toBe(0);
  });

  it("does not retry non-40001 failures or fall back when the v2 probe is unavailable", async () => {
    const unavailableCalls: string[] = [];
    const unavailable = contextWithRpc(async (name) => {
      unavailableCalls.push(name);
      return {
        data: null,
        error: {
          code: "PGRST202",
          message: "Could not find public.scratchpad_intake_metadata_probe"
        }
      };
    });

    const missingFailure = await intakeScratchpadNote(unavailable.context, request())
      .catch((error) => error);
    expect(missingFailure).toMatchObject({
      code: "PGRST202",
      rpc: "scratchpad_intake_metadata_probe",
      attempts: 1
    });
    expect(unavailableCalls).toEqual(["scratchpad_intake_metadata_probe"]);

    const deniedCalls: string[] = [];
    const denied = contextWithRpc(async (name) => {
      deniedCalls.push(name);
      if (name === "scratchpad_intake_metadata_probe") {
        return { data: [absentProbe()], error: null };
      }
      return {
        data: null,
        error: { code: "42501", message: "permission denied" }
      };
    });
    const deniedFailure = await intakeScratchpadNote(denied.context, request())
      .catch((error) => error);
    expect(deniedFailure).toMatchObject({
      code: "42501",
      rpc: "scratchpad_intake_atomic_v2",
      attempts: 1
    });
    expect(deniedCalls).toEqual([
      "scratchpad_intake_metadata_probe",
      "scratchpad_intake_atomic_v2"
    ]);
    expect([...unavailableCalls, ...deniedCalls]).not.toContain("scratchpad_intake_atomic");
  });

  it("surfaces oversized legacy metadata as a typed repair error without raw JSON", async () => {
    const calls: string[] = [];
    const { context, dataset } = contextWithRpc(async (name) => {
      calls.push(name);
      return {
        data: [existingProbe(null, {
          metadata_octets: 40_000,
          metadata_too_large: true
        })],
        error: null
      };
    });

    const failure = await intakeScratchpadNote(context, request()).catch((error) => error);

    expect(failure).toBeInstanceOf(ScratchpadMetadataRepairRequiredError);
    expect(failure).toMatchObject({
      code: "scratchpad_metadata_repair_required",
      canonicalId: CANONICAL_ID,
      metadataSha256: DIGEST_A,
      metadataOctets: 40_000
    });
    expect(String(failure)).not.toMatch(/metadata.*\{|FAKE_TEST_TOKEN/i);
    expect(calls).toEqual(["scratchpad_intake_metadata_probe"]);
    expect(dataset.scratchpadNotes).toEqual([]);
    expect(context.idAliases.size).toBe(0);
  });

  it("requires repair for bounded-byte legacy JSON that violates structural bounds", async () => {
    const metadata = Object.fromEntries(
      Array.from({ length: 129 }, (_, index) => [`key${index}`, index])
    );
    const calls: string[] = [];
    const { context } = contextWithRpc(async (name) => {
      calls.push(name);
      return { data: [existingProbe(metadata)], error: null };
    });

    const failure = await intakeScratchpadNote(context, request()).catch((error) => error);

    expect(failure).toBeInstanceOf(ScratchpadMetadataRepairRequiredError);
    expect(failure).toMatchObject({
      code: "scratchpad_metadata_repair_required",
      canonicalId: CANONICAL_ID
    });
    expect(String(failure)).not.toContain("key128");
    expect(calls).toEqual(["scratchpad_intake_metadata_probe"]);
  });

  it("rejects an unsafe v2 response before mapping, aliasing, or caching it", async () => {
    const unsafeMetadata = { payload: "x".repeat(4_097), token: FAKE_SECRET };
    const { context, dataset } = contextWithRpc(async (name, args) => {
      if (name === "scratchpad_intake_metadata_probe") {
        return { data: [absentProbe()], error: null };
      }
      return {
        data: [{
          note: canonicalRow(args, { metadata: unsafeMetadata }),
          outcome: "created"
        }],
        error: null
      };
    });

    await expect(intakeScratchpadNote(context, request()))
      .rejects.toThrow(/returned unsafe canonical metadata/i);
    expect(dataset.scratchpadNotes).toEqual([]);
    expect(context.idAliases.size).toBe(0);
    expect(JSON.stringify({ dataset, aliases: [...context.idAliases] })).not.toContain(FAKE_SECRET);
  });
});

describe("Supabase scratchpad correlation lookup (findCorrelationPartnerId)", () => {
  const LOOKUP_NOW = "2026-07-24T10:30:00.000Z";
  const WINDOW_CUTOFF = "2026-07-24T10:20:00.000Z";
  const OTHER_ACTOR_ID = "40000000-0000-4000-8000-000000000002";
  const FAKE_SERVICE_ROLE_KEY = "FAKE_TEST_SERVICE_ROLE_VALUE_NOT_A_CREDENTIAL";

  type RecordedCall = [method: string, ...args: unknown[]];
  type RecordedQuery = { table: string; calls: RecordedCall[] };
  type PostgrestReply = { data: DbRecord[] | null; error: RpcError | null };

  function secondsBefore(seconds: number): string {
    return new Date(Date.parse(LOOKUP_NOW) - seconds * 1_000).toISOString();
  }

  function noteRow(id: string, overrides: DbRecord = {}): DbRecord {
    const seenAt = typeof overrides.last_seen_at === "string" ? overrides.last_seen_at : secondsBefore(60);
    return {
      id,
      workspace_id: WORKSPACE_ID,
      project_id: PROJECT_ID,
      scope: "project",
      owner_id: OWNER_ID,
      created_by: ACTOR_ID,
      surface: "codex",
      runtime_family: "coding-agent",
      kind: "bug",
      area: "tool:hub_call",
      severity: "medium",
      status: "open",
      title: `Note ${id}`,
      body: `Body ${id}`,
      source_receipt_ids: [],
      labels: [],
      metadata: {},
      occurrence_count: 1,
      first_seen_at: seenAt,
      last_seen_at: seenAt,
      reporter_actor_ids: [ACTOR_ID],
      reporter_surfaces: ["codex"],
      duplicate_of_id: null,
      related_note_ids: [],
      created_at: seenAt,
      updated_at: seenAt,
      ...overrides
    };
  }

  /** A real SupabaseHubStore over a PostgREST double that records every chained builder call. */
  function recordingStore(reply: (query: RecordedQuery) => PostgrestReply) {
    const queries: RecordedQuery[] = [];
    const client = {
      from(table: string) {
        const recorded: RecordedQuery = { table, calls: [] };
        queries.push(recorded);
        const builder: Record<string, unknown> = {
          then(resolve: (value: PostgrestReply) => unknown, reject: (reason: unknown) => unknown) {
            return Promise.resolve().then(() => reply(recorded)).then(resolve, reject);
          }
        };
        for (const method of ["select", "eq", "is", "in", "gte", "order", "range", "abortSignal"]) {
          builder[method] = (...args: unknown[]) => {
            recorded.calls.push([method, ...args]);
            return builder;
          };
        }
        return builder;
      },
      rpc: () => Promise.resolve({ data: [], error: null })
    } as unknown as SupabaseClient;
    const store = new SupabaseHubStore(freshDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: FAKE_SERVICE_ROLE_KEY,
      client
    });
    return { store, queries };
  }

  function isAreaRead(query: RecordedQuery): boolean {
    return query.calls.some(([method, column]) => method === "in" && column === "area");
  }

  function isMetadataRead(query: RecordedQuery): boolean {
    return query.calls.some(([method, column]) => method === "eq" && column === "metadata->>toolName");
  }

  function scratchpadReads(queries: RecordedQuery[]) {
    const reads = queries.filter((query) => query.table === "scratchpad_notes");
    expect(reads).toHaveLength(2);
    return {
      area: reads.find(isAreaRead)?.calls,
      metadata: reads.find(isMetadataRead)?.calls
    };
  }

  it("pushes scope, window, canonical-open, and trimmed tool filters into two ordered paged reads", async () => {
    const { store, queries } = recordingStore(() => ({ data: [], error: null }));

    await expect(store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName: "  hub_call  ",
      excludeNoteId: NOTE_ID,
      now: LOOKUP_NOW
    })).resolves.toBeUndefined();

    const shared: RecordedCall[] = [
      ["select", "*"],
      ["eq", "workspace_id", WORKSPACE_ID],
      ["eq", "project_id", PROJECT_ID],
      ["gte", "updated_at", WINDOW_CUTOFF],
      ["in", "status", ["open", "triaged"]],
      ["is", "duplicate_of_id", null]
    ];
    const ordering: RecordedCall[] = [
      ["order", "updated_at", { ascending: true }],
      ["order", "id", { ascending: true }],
      ["range", 0, 999]
    ];
    const reads = scratchpadReads(queries);
    expect(reads.area).toEqual([
      ...shared,
      ["in", "area", ["tool:hub_call", "tool: hub_call"]],
      ...ordering
    ]);
    expect(reads.metadata).toEqual([...shared, ["eq", "metadata->>toolName", "hub_call"], ...ordering]);
  });

  it("scopes a workspace-global lookup with project_id IS NULL instead of a project match", async () => {
    const { store, queries } = recordingStore(() => ({ data: [], error: null }));

    await store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      actorId: ACTOR_ID,
      toolName: "hub_call",
      now: new Date(LOOKUP_NOW)
    });

    const reads = scratchpadReads(queries);
    for (const calls of [reads.area, reads.metadata]) {
      expect(calls).toContainEqual(["is", "project_id", null]);
      expect(calls).toContainEqual(["gte", "updated_at", WINDOW_CUTOFF]);
      expect(calls?.some(([method, column]) => method === "eq" && column === "project_id")).toBe(false);
    }
  });

  it.each(["", "   "])("issues no read for the blank tool name %j", async (toolName) => {
    const { store, queries } = recordingStore(() => ({ data: [], error: null }));

    await expect(store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName,
      now: LOOKUP_NOW
    })).resolves.toBeUndefined();
    expect(queries).toEqual([]);
  });

  it("merges both reads and picks the newest DB candidate, ignoring the cached snapshot", async () => {
    const olderAreaHit = noteRow("70000000-0000-4000-8000-000000000001", { last_seen_at: secondsBefore(8 * 60) });
    const sharedHit = noteRow("70000000-0000-4000-8000-000000000002", {
      last_seen_at: secondsBefore(3 * 60),
      metadata: { toolName: "hub_call" }
    });
    const metadataOnlyHit = noteRow("70000000-0000-4000-8000-000000000003", {
      area: "scratchpad",
      metadata: { toolName: "hub_call" },
      last_seen_at: secondsBefore(60)
    });
    const { store } = recordingStore((query) => ({
      data: isAreaRead(query) ? [olderAreaHit, sharedHit] : [sharedHit, metadataOnlyHit],
      error: null
    }));
    // A fresher same-tool note that exists only in the cached snapshot must not be chosen:
    // the write path hydrates kernel-only, so the lookup has to answer from the DB rows.
    store.snapshot().scratchpadNotes.push({
      ...request().record,
      id: "70000000-0000-4000-8000-0000000000ff",
      area: "tool:hub_call",
      lastSeenAt: secondsBefore(5),
      updatedAt: secondsBefore(5)
    });

    await expect(store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName: "hub_call",
      excludeNoteId: NOTE_ID,
      now: LOOKUP_NOW
    })).resolves.toBe(metadataOnlyHit.id);
  });

  it("maps last_seen_at, reporters, and the excluded id from rows before choosing", async () => {
    const rows = [
      noteRow(NOTE_ID, { last_seen_at: secondsBefore(10) }),
      noteRow("70000000-0000-4000-8000-000000000011", {
        last_seen_at: secondsBefore(11 * 60),
        updated_at: secondsBefore(30)
      }),
      noteRow("70000000-0000-4000-8000-000000000012", {
        created_by: OTHER_ACTOR_ID,
        reporter_actor_ids: [OTHER_ACTOR_ID],
        last_seen_at: secondsBefore(20)
      }),
      noteRow("70000000-0000-4000-8000-000000000013", {
        created_by: OTHER_ACTOR_ID,
        reporter_actor_ids: [OTHER_ACTOR_ID, ACTOR_ID],
        last_seen_at: secondsBefore(5 * 60)
      }),
      noteRow("70000000-0000-4000-8000-000000000014", { last_seen_at: secondsBefore(6 * 60) })
    ];
    const { store } = recordingStore((query) => ({ data: isAreaRead(query) ? rows : [], error: null }));

    await expect(store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName: "hub_call",
      excludeNoteId: NOTE_ID,
      now: LOOKUP_NOW
    })).resolves.toBe("70000000-0000-4000-8000-000000000013");
  });

  // The store context reclassifies a statement timeout as its own query-timeout; either way the
  // lookup rejects and intakeObservation keeps its snapshot correlation.
  it.each([
    ["a PostgREST error", "permission denied for table scratchpad_notes", /scratchpad_notes select failed: permission denied for table scratchpad_notes/],
    ["a statement timeout", "canceling statement due to statement timeout", /scratchpad_notes select failed: query-timeout/]
  ])("rejects when a candidate read returns %s", async (_label, message, expected) => {
    const { store } = recordingStore((query) => isMetadataRead(query)
      ? { data: null, error: { message } }
      : { data: [], error: null });

    await expect(store.findCorrelationPartnerId({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      toolName: "hub_call",
      now: LOOKUP_NOW
    })).rejects.toThrow(expected);
  });

  describe("scratchpad intake CAS and receipts delay edge cases", () => {
    it("handles non-finite attempt and RNG outputs safely in receiptInsertRetryDelayMs", async () => {
      const { receiptInsertRetryDelayMs } = await import("../src/supabase/repositories/receipts.js");
      expect(Number.isNaN(receiptInsertRetryDelayMs(NaN, () => NaN))).toBe(false);
      expect(receiptInsertRetryDelayMs(-5, () => 0.5)).toBeGreaterThan(0);
    });

    it("retries scratchpad metadata probe on 40001 serialization error", async () => {
      const { executeScratchpadIntakeCas } = await import("../src/supabase/repositories/scratchpad-cas.js");
      let probeCalls = 0;
      const ctx = {
        client: {
          rpc: async (rpcName: string) => {
            if (rpcName === "scratchpad_intake_metadata_probe") {
              probeCalls++;
              if (probeCalls === 1) {
                return { data: null, error: { code: "40001", message: "Serialization failure" } };
              }
              return { data: [{ canonical_id: null, metadata: null, metadata_sha256: null, metadata_octets: null, metadata_too_large: false }], error: null };
            }
            if (rpcName === "scratchpad_intake_atomic_v2") {
              return { data: [{ note: { metadata: {} }, outcome: "created" }], error: null };
            }
            return { data: [], error: null };
          }
        },
        recordStoreRead: () => {},
        recordStoreWrite: () => {}
      } as any;

      const result = await executeScratchpadIntakeCas(ctx, {
        note: { workspace_id: "ws1", project_id: "p1", metadata: {} } as any,
        occurrence: { workspace_id: "ws1", project_id: "p1", metadata: {} } as any,
        contentKey: "key",
        normalizationVersion: 1
      });

      expect(probeCalls).toBe(2);
      expect(result.outcome).toBe("created");
    });
  });
});

