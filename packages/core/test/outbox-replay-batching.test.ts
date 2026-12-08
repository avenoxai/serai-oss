import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { afterEach, describe, expect, it } from "vitest";
import { createSkillAttributionEvent } from "../src/skill-attribution.js";
import { createEmptyDataset } from "../src/store.js";
import { appendOutboxRecord, drainOutbox, outboxPendingDepth, readOutboxDeadLetters } from "../src/store/mirror.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { HookEventRecord, PolicyDecisionEvent } from "../src/types.js";
import { DB_FIXTURE_KEY, DB_FIXTURE_URL, DB_NOW, DB_SCOPE } from "./helpers/db-request-recorder.js";

// SYNCDAEMON-0924-FLUSH, step 1: measure before batching. The live row (V6 report §2C) put outbox
// replay at ~190 ms per record, 100 records per 19.4 s slice, a ~316 records/min ceiling that about
// 18 hooking sessions can outpace. This pins the request shape behind that number with only the
// HTTP transport simulated: the real Supabase client, store, write queue and drain run unchanged.
//
// What it establishes:
// - every replayed hook-path record costs one PostgREST write, plus two one-time scope reads
//   (ceilings: a batching change lowers them, and must never raise them silently);
// - the store's write queue dispatches those writes strictly one at a time, in seq order, so a
//   slice's wall time is (writes x round trip). Measured with this fixture, median of 5 runs:
//   202 requests, 1.43 s at a 5 ms round trip and 4.5 s at 20 ms, linear in round trips. That is
//   the live ~190 ms/record row: one write per record at the live round trip.
// - a permanently failing row is quarantined on its own while every other row lands, the
//   invariant a coalescing window would have to keep (SYNCDAEMON-0924-FLUSH acceptance 2).

const ACTOR_ID = "10000000-0000-4000-8000-000000000004";
const OWNER_ID = "10000000-0000-4000-8000-000000000003";
const SKILL_ID = "10000000-0000-4000-8000-000000000006";
const RECEIPT_ID = "10000000-0000-4000-8000-000000000007";

const uuid = (prefix: number, index: number): string =>
  `${String(prefix).padStart(8, "0")}-0000-4000-8000-${String(index).padStart(12, "0")}`;

interface ReplayRequest {
  method: string;
  table: string;
  rows: number;
  status: number;
}

/**
 * PostgREST stand-in: every request waits `latencyMs` and is counted, with the number of requests
 * in flight at once tracked. Reads answer the scope identity rows; writes echo the rows they sent.
 */
function replayTransport(latencyMs: number, options: { failRowId?: string } = {}) {
  const requests: ReplayRequest[] = [];
  /** Row ids each table accepted, across every successful write. */
  const landed = new Map<string, Set<string>>();
  let inFlight = 0;
  let maxInFlight = 0;
  const identity: Record<string, Record<string, unknown>[]> = {
    workspaces: [{ id: DB_SCOPE.workspaceId, owner_id: OWNER_ID, slug: "replay", name: "Replay", settings: {}, created_at: DB_NOW }],
    projects: [{ id: DB_SCOPE.projectId, workspace_id: DB_SCOPE.workspaceId, owner_id: OWNER_ID, slug: "replay", name: "Replay", created_at: DB_NOW, updated_at: DB_NOW }],
    agent_identities: [{ id: ACTOR_ID, workspace_id: DB_SCOPE.workspaceId, owner_id: OWNER_ID, surface: "codex", created_at: DB_NOW }]
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== DB_FIXTURE_URL || !url.pathname.startsWith("/rest/v1/")) {
      throw new Error(`Unexpected endpoint in replay fixture: ${url.origin}${url.pathname}`);
    }
    const table = url.pathname.slice("/rest/v1/".length);
    const text = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, latencyMs));
      const single = request.headers.get("accept")?.includes("application/vnd.pgrst.object+json") ?? false;
      const parsed: unknown = text ? JSON.parse(text) : undefined;
      const read = request.method === "GET" || request.method === "HEAD";
      const rows = (read
        ? identity[table] ?? []
        : Array.isArray(parsed) ? parsed : parsed === undefined ? [] : [parsed]) as Array<Record<string, unknown>>;
      if (!read && options.failRowId && rows.some((row) => row.id === options.failRowId)) {
        requests.push({ method: request.method, table, rows: rows.length, status: 400 });
        return new Response(JSON.stringify({
          code: "23514", message: `new row for relation "${table}" violates check constraint "replay_poison"`, details: null, hint: null
        }), { status: 400, headers: { "content-type": "application/json" } });
      }
      requests.push({ method: request.method, table, rows: rows.length, status: request.method === "POST" ? 201 : 200 });
      if (!read) {
        const ids = landed.get(table) ?? new Set<string>();
        for (const row of rows) ids.add(String(row.id));
        landed.set(table, ids);
      }
      const body = single ? rows[0] ?? null : rows;
      return new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
        status: request.method === "POST" ? 201 : 200,
        headers: { "content-type": "application/json", "content-range": `0-${Math.max(0, rows.length - 1)}/*` }
      });
    } finally {
      inFlight -= 1;
    }
  };
  return { requests, landed, fetch, maxInFlight: () => maxInFlight };
}

function replayStore(fetch: typeof globalThis.fetch): SupabaseHubStore {
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch }
  });
  return new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
}

function hookEvent(index: number): HookEventRecord {
  return {
    id: uuid(20, index),
    workspaceId: DB_SCOPE.workspaceId,
    projectId: DB_SCOPE.projectId,
    scope: "project",
    actorId: ACTOR_ID,
    surface: "codex",
    eventName: "PostToolUse",
    toolName: `tool_${index}`,
    decision: "allow",
    reason: "replay measurement",
    createdAt: DB_NOW,
    metadata: { index }
  };
}

function attributionEvent(index: number) {
  return createSkillAttributionEvent({
    id: uuid(30, index),
    workspaceId: DB_SCOPE.workspaceId,
    projectId: DB_SCOPE.projectId,
    skillId: SKILL_ID,
    eventKind: "load",
    evidenceClass: "hook_observed_load",
    sourceKind: "hook_event",
    polarity: "neutral",
    receiptIds: [RECEIPT_ID],
    sourceIdentity: `replay-${index}`,
    occurredAt: DB_NOW,
    metadata: { actorId: ACTOR_ID }
  });
}

function policyDecision(index: number): PolicyDecisionEvent {
  return {
    id: uuid(40, index),
    workspaceId: DB_SCOPE.workspaceId,
    projectId: DB_SCOPE.projectId,
    scope: "project",
    actorId: ACTOR_ID,
    bundleKey: "replay-bundle",
    bundleVersion: "1",
    decision: "allow",
    resourceKind: "Tool",
    resourceId: `tool_${index}`,
    actionFamily: "execute",
    matchedPolicyIds: [],
    slicedPolicyIds: [],
    evaluationMs: 1,
    createdAt: DB_NOW,
    expiresAt: "2026-12-27T00:00:00.000Z"
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The mix a hooking session journals: hook events, skill attribution, policy decisions. */
function queueMixedRecords(dir: string): Record<string, string[]> {
  const ids: Record<string, string[]> = { hook_events: [], skill_attribution_events: [], policy_decision_events: [] };
  for (let index = 0; index < 200; index += 1) {
    const lane = index % 4;
    if (lane < 2) {
      const event = hookEvent(index);
      appendOutboxRecord(dir, "appendHookEvent", [event]);
      ids.hook_events!.push(event.id);
    } else if (lane === 2) {
      const event = attributionEvent(index);
      appendOutboxRecord(dir, "appendSkillAttributionEvent", [event]);
      ids.skill_attribution_events!.push(event.id);
    } else {
      const event = policyDecision(index);
      appendOutboxRecord(dir, "appendPolicyDecisionEvent", [event]);
      ids.policy_decision_events!.push(event.id);
    }
  }
  return ids;
}

const sorted = (values: Iterable<string>): string[] => [...values].sort();

describe("outbox replay request shape (SYNCDAEMON-0924-FLUSH baseline)", () => {
  it("replays 200 mixed hook-path records with at most one serialized PostgREST write each", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-replay-batching-"));
    dirs.push(dir);
    const ids = queueMixedRecords(dir);
    const transport = replayTransport(1);
    const store = replayStore(transport.fetch);

    const result = await drainOutbox(dir, store, (signal) => store.flush({ signal }), { maxRecordsPerDrain: 200 });

    expect(result.errors).toEqual([]);
    expect(result.pushed).toBe(200);
    expect(outboxPendingDepth(dir)).toBe(0);
    const writes = transport.requests.filter((request) => request.method !== "GET" && request.method !== "HEAD");
    const writesByTable = writes.reduce<Record<string, number>>((counts, request) => {
      counts[request.table] = (counts[request.table] ?? 0) + 1;
      return counts;
    }, {});
    // Ceilings, measured: one write per record today (nothing is coalesced). Lower them when a
    // change batches a table; never raise them without saying why.
    const ceilings: Record<string, number> = { hook_events: 100, skill_attribution_events: 50, policy_decision_events: 50 };
    expect(Object.keys(writesByTable).sort()).toEqual(Object.keys(ceilings).sort());
    for (const [table, ceiling] of Object.entries(ceilings)) expect(writesByTable[table]).toBeLessThanOrEqual(ceiling);
    // Every record's row reached its table, batched or not.
    for (const [table, expected] of Object.entries(ids)) expect(sorted(transport.landed.get(table) ?? [])).toEqual(sorted(expected));
    // The write queue never overlaps two requests: writes reach PostgREST in seq order, and a
    // slice's wall time is requests x round trip.
    expect(transport.maxInFlight()).toBe(1);
    // Scope resolution is memoized: two reads (workspace, project) for the whole slice.
    const reads = transport.requests.filter((request) => request.method === "GET" || request.method === "HEAD");
    expect(reads.map((request) => request.table)).toEqual(["workspaces", "projects"]);
  });

  it("quarantines one permanently failing row on its own while every other row lands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-replay-batching-poison-"));
    dirs.push(dir);
    const ids = queueMixedRecords(dir);
    const poison = ids.hook_events![21]!;
    const transport = replayTransport(1, { failRowId: poison });
    const store = replayStore(transport.fetch);

    const result = await drainOutbox(dir, store, (signal) => store.flush({ signal }), { maxRecordsPerDrain: 200 });

    expect(result.pushed).toBe(199);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(outboxPendingDepth(dir)).toBe(0);
    const quarantined = readOutboxDeadLetters(dir);
    expect(quarantined.map((letter) => letter.record.method)).toEqual(["appendHookEvent"]);
    expect((quarantined[0]!.record.args[0] as { id: string }).id).toBe(poison);
    expect(sorted(transport.landed.get("hook_events") ?? [])).toEqual(sorted(ids.hook_events!.filter((id) => id !== poison)));
    expect(sorted(transport.landed.get("skill_attribution_events") ?? [])).toEqual(sorted(ids.skill_attribution_events!));
    expect(sorted(transport.landed.get("policy_decision_events") ?? [])).toEqual(sorted(ids.policy_decision_events!));
    expect(transport.maxInFlight()).toBe(1);
  });
});
