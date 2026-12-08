import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDemoDataset } from "../src/fixtures.js";
import { createSkillForgeObservation } from "../src/skill-forge/evaluate.js";
import { appendOutboxRecord, drainOutbox, MirrorSnapshotStore, readOutboxDeadLetters, readOutboxRecords } from "../src/store/mirror.js";
import { createEmptyDataset } from "../src/store/empty-dataset.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

const workspaceId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";
const ownerId = "00000000-0000-4000-8000-000000000003";
const actorId = "00000000-0000-4000-8000-000000000004";
const sessionId = "00000000-0000-4000-8000-000000000005";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function observation() {
  const minted = createSkillForgeObservation({
    workspaceId, projectId, actorId, sessionId, surface: "codex", eventName: "Stop",
    summary: "DB02 lost response retry", sourceReceiptIds: []
  });
  return { ...minted, id: "00000000-0000-4000-8000-000000000006", sourceObservationId: "00000000-0000-4000-8000-000000000006" };
}

function clientWithLostFirstResponse(commitBeforeLoss: boolean) {
  const sessions: Record<string, unknown>[] = [{
    id: sessionId, workspace_id: workspaceId, project_id: projectId, owner_id: ownerId,
    scope: "project", agent_id: actorId, title: "DB02 retry"
  }];
  let rpcCalls = 0;
  const committedSources = new Set<string>();
  const rpcSources: string[] = [];
  let canonicalRow: Record<string, unknown> | undefined;

  function acceptedResult(request: Record<string, unknown>): Record<string, unknown> {
    const sourceId = String(request.source_observation_id);
    const replayed = committedSources.has(sourceId);
    if (!replayed) {
      committedSources.add(sourceId);
      if (!canonicalRow) {
        const { version: _version, observed_at: observedAt, ...row } = request;
        canonicalRow = {
          ...row,
          metadata: { ...(request.metadata as object), occurrenceCount: 1, lastSeenAt: observedAt },
          created_at: observedAt
        };
      } else {
        canonicalRow.source_receipt_ids = [...new Set([
          ...(canonicalRow.source_receipt_ids as string[]),
          ...(request.source_receipt_ids as string[])
        ])];
        canonicalRow.signal_kinds = [...new Set([
          ...(canonicalRow.signal_kinds as string[]),
          ...(request.signal_kinds as string[])
        ])];
        canonicalRow.metadata = {
          ...(canonicalRow.metadata as object),
          occurrenceCount: committedSources.size,
          lastSeenAt: request.observed_at
        };
      }
    }
    const canonical = JSON.stringify(canonicalRow);
    return {
      canonical_id: canonicalRow!.id,
      version: request.version,
      replayed,
      source_observation_id: sourceId,
      occurrenceDelta: replayed ? 0 : 1,
      provenanceDelta: 0,
      projectionCodec: "postgres-jsonb-text.v1",
      projectionCanonical: canonical,
      projectionDigest: createHash("sha256").update(canonical).digest("hex"),
      projectionOrder: {
        scheme: "accepted-delivery-cardinality.v1",
        revision: String(committedSources.size)
      }
    };
  }
  function makeBuilder(table: string) {
    let single = false;
    const equals = new Map<string, unknown>();
    const result = () => {
      if (table === "workspaces") return { data: single ? { id: workspaceId, owner_id: ownerId } : [{ id: workspaceId, owner_id: ownerId }], error: null };
      if (table === "projects") return { data: single ? { id: projectId, workspace_id: workspaceId, owner_id: ownerId } : [{ id: projectId, workspace_id: workspaceId, owner_id: ownerId }], error: null };
      if (table === "sessions") {
        const rows = sessions.filter((row) => [...equals].every(([key, value]) => row[key] === value));
        return { data: single ? rows[0] ?? null : rows, error: null };
      }
      return { data: single ? null : [], error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (key: string, value: unknown) => { equals.set(key, value); return builder; },
      or: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => { single = true; return builder; },
      upsert: () => Promise.resolve({ error: null }),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject)
    };
    return builder;
  }
  const client = {
    from: (table: string) => makeBuilder(table),
    rpc: async (_name: string, args: { p_request: Record<string, unknown> }) => {
      rpcCalls += 1;
      const sourceId = String(args.p_request.source_observation_id);
      rpcSources.push(sourceId);
      if (rpcCalls === 1) {
        if (commitBeforeLoss) acceptedResult(args.p_request);
        return { data: null, error: { code: "", message: "network response lost after commit" } };
      }
      const request = args.p_request;
      return {
        data: acceptedResult(request),
        error: null
      };
    }
  } as unknown as SupabaseClient;
  return {
    client,
    rpcCalls: () => rpcCalls,
    remoteCommitted: () => committedSources.size > 0,
    rpcSources: () => [...rpcSources]
  };
}

describe("DB02 delivery failure recovery (transport simulation)", () => {
  it.each([
    ["no remote effect", false],
    ["commit then lost response", true]
  ] as const)("re-arms the original RPC after %s before ACK", async (_label, commitBeforeLoss) => {
    const dir = mkdtempSync(join(tmpdir(), "db02-delivery-rearm-"));
    dirs.push(dir);
    const original = observation();
    appendOutboxRecord(dir, "appendSkillForgeObservation", [original]);
    const transport = clientWithLostFirstResponse(commitBeforeLoss);
    const targetDataset = createDemoDataset();
    targetDataset.skillForgeObservations = [];
    const target = new SupabaseHubStore(targetDataset, {
      url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client: transport.client
    });

    const first = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });
    const second = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });

    expect(first).toMatchObject({ deferred: true, lastSeq: 0 });
    expect(second).toMatchObject({ deferred: false, lastSeq: 1, errors: [] });
    expect(transport.rpcCalls()).toBe(2);
    expect(transport.remoteCommitted()).toBe(true);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("rejects deterministic admission breaches before a producer can return a delivery", () => {
    const make = (overrides: Record<string, unknown>) => () => createSkillForgeObservation({
      workspaceId, projectId, actorId, sessionId, surface: "codex", eventName: "Stop",
      summary: "valid", sourceReceiptIds: [], ...overrides
    });
    expect(make({ summary: "x".repeat(16_385) })).toThrow(/summary exceeds 16384/);
    expect(make({ metadata: { payload: "x".repeat(32_769) } })).toThrow(/metadata exceeds 32768/);

    const dir = mkdtempSync(join(tmpdir(), "db02-delivery-preflight-"));
    dirs.push(dir);
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const invalid = { ...observation(), summary: "x".repeat(16_385) };
    expect(() => mirror.appendSkillForgeObservation(invalid)).toThrow(/summary exceeds 16384/);
    expect(mirror.snapshot().skillForgeObservations).toHaveLength(0);
    expect(readOutboxRecords(dir)).toHaveLength(0);
    expect(mirror.hasPendingOutbox()).toBe(false);
  });

  it("leaves no visible observation when its filesystem outbox append fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "db02-delivery-append-fault-"));
    dirs.push(dir);
    writeFileSync(join(dir, "outbox.segments"), "not a directory");
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const original = observation();

    expect(() => mirror.appendSkillForgeObservation(original)).toThrow(/Mirror outbox append failed/);
    expect(mirror.snapshot().skillForgeObservations).not.toContainEqual(original);
    expect(mirror.hasPendingOutbox()).toBe(false);
  });

  it("re-arms original A after distinct same-semantic B mutates the local canonical projection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "db02-delivery-a-b-a-"));
    dirs.push(dir);
    const sourceA = observation();
    const sourceB = {
      ...sourceA,
      id: "00000000-0000-4000-8000-000000000007",
      sourceObservationId: "00000000-0000-4000-8000-000000000007",
      createdAt: "2026-09-12T00:01:00.000Z",
      signalKinds: ["error-recovery" as const]
    };
    appendOutboxRecord(dir, "appendSkillForgeObservation", [sourceA]);
    const transport = clientWithLostFirstResponse(false);
    const targetDataset = createDemoDataset();
    targetDataset.skillForgeObservations = [];
    const target = new SupabaseHubStore(targetDataset, {
      url: "http://127.0.0.1:1", serviceRoleKey: "test-key", client: transport.client
    });

    const firstA = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });
    target.appendSkillForgeObservation(sourceB);
    await target.flush();
    const retryA = await drainOutbox(dir, target, () => target.flush(), { maxRecordsPerFlush: 1 });

    expect(firstA).toMatchObject({ deferred: true, lastSeq: 0 });
    expect(retryA).toMatchObject({ deferred: false, lastSeq: 1, errors: [] });
    expect(transport.rpcSources()).toEqual([sourceA.sourceObservationId, sourceB.sourceObservationId, sourceA.sourceObservationId]);
    expect(readOutboxRecords(dir)).toHaveLength(0);
    expect(readOutboxDeadLetters(dir)).toHaveLength(0);
    expect(target.snapshot().skillForgeObservations).toHaveLength(1);
    expect(target.snapshot().skillForgeObservations[0]?.metadata).toMatchObject({ occurrenceCount: 2 });
  });
});
