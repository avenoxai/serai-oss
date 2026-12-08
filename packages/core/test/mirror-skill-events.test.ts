import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDemoDataset } from "../src/fixtures.js";
import { evaluateHookEvent } from "../src/harness.js";
import { persistHookEvaluationOnHostStore } from "../src/host-integration.js";
import { createReceipt } from "../src/receipt.js";
import { createSkillApplicationAttributionEvent, createSkillAttributionEvent } from "../src/skill-attribution.js";
import { slugifySkillName } from "../src/skills.js";
import {
  createEmptyDataset,
  drainOutbox,
  InMemoryHubStore,
  MirrorSnapshotStore,
  readOutboxRecords,
  readSyncState
} from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";

// Evidence model v2 durability: closeout attribution/outcome events emitted on the
// MIRROR hook path used to mutate only the short-lived hook process and vanish —
// appendSkillAttributionEvent/appendSkillOutcomeEvent were absent from
// OUTBOX_WRITE_METHODS, so the ledger rows that feed autonomous promotion never
// reached the durable store. These tests pin outbox capture + idempotent replay.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "serai-mirror-skill-events-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "codex" as const };

function firstScopedSkill(store: MirrorSnapshotStore) {
  const skill = store.snapshot().skills.find((item) =>
    item.workspaceId === SCOPE.workspaceId &&
    (item.scope === "global" || item.projectId === SCOPE.projectId));
  if (!skill) throw new Error("demo dataset has no in-scope skill fixture");
  return skill;
}

type AttributionWriteResult = { error: { code?: string; message: string } | null };

function createAttributionSupabaseClient(
  resultForAttempt: (attempt: number) => AttributionWriteResult
): {
  client: SupabaseClient;
  state: { attempts: number; persistedRows: Array<Record<string, unknown>> };
} {
  const state = { attempts: 0, persistedRows: [] as Array<Record<string, unknown>> };
  const workspaceId = "00000000-0000-4000-8000-000000000101";
  const projectId = "00000000-0000-4000-8000-000000000102";
  const ownerId = "00000000-0000-4000-8000-000000000103";

  function builderFor(table: string): Record<string, unknown> {
    let single = false;
    const base: Record<string, unknown> = {};
    const proxy = new Proxy(base, {
      get(target, property, receiver) {
        if (property === "upsert") {
          return (row: Record<string, unknown>) => {
            if (table !== "skill_attribution_events") {
              return Promise.resolve({ data: null, error: null });
            }
            state.attempts += 1;
            const result = resultForAttempt(state.attempts);
            if (!result.error) state.persistedRows.push(row);
            return Promise.resolve({ data: null, ...result });
          };
        }
        if (property === "maybeSingle" || property === "single") {
          return () => {
            single = true;
            return proxy;
          };
        }
        if (property === "then") {
          return (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => {
            const data = table === "workspaces" && single
              ? { id: workspaceId, owner_id: ownerId, slug: "northwind" }
              : table === "projects" && single
                ? { id: projectId, owner_id: ownerId, slug: "serai" }
                : single
                  ? null
                  : [];
            return Promise.resolve({ data, error: null }).then(onFulfilled, onRejected);
          };
        }
        if (property in target) return Reflect.get(target, property, receiver);
        return () => proxy;
      }
    });
    return proxy;
  }

  return {
    client: { from: (table: string) => builderFor(table) } as unknown as SupabaseClient,
    state
  };
}

function appendOneAttributionRecord(mirror: MirrorSnapshotStore) {
  const event = createSkillAttributionEvent({
    workspaceId: SCOPE.workspaceId,
    projectId: SCOPE.projectId,
    skillId: "skill_outbox_durability",
    eventKind: "load",
    evidenceClass: "hook_observed_load",
    sourceKind: "hook_event",
    polarity: "neutral",
    sessionId: "sess_skill_attr_outbox_durability",
    occurredAt: "2026-07-11T20:00:00.000Z"
  });
  mirror.appendSkillAttributionEvent(event);
  return event;
}

describe("mirror outbox capture of closeout skill events", () => {
  it("retains a skill attribution record when the first PostgREST write fails, then compacts it after retry", async () => {
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    const event = appendOneAttributionRecord(mirror);
    const fake = createAttributionSupabaseClient((attempt) => ({
      error: attempt === 1
        ? { code: "PGRST500", message: "transient skill attribution write failure" }
        : null
    }));
    const targetOptions = {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    };

    const firstTarget = new SupabaseHubStore(createEmptyDataset(), targetOptions);
    const first = await drainOutbox(dir, firstTarget, () => firstTarget.flush());

    expect(first).toMatchObject({ deferred: true, pushed: 0, lastSeq: 0 });
    expect(fake.state.attempts).toBe(1);
    expect(fake.state.persistedRows).toHaveLength(0);
    expect(readSyncState(dir).lastPushedSeq).toBe(0);
    expect(readOutboxRecords(dir)).toHaveLength(1);

    // A later sync tick builds or refreshes its network store from durable state.
    // Replaying into that clean target must retry the same outbox row, then ACK it.
    const retryTarget = new SupabaseHubStore(createEmptyDataset(), targetOptions);
    const second = await drainOutbox(dir, retryTarget, () => retryTarget.flush());

    expect(second).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts).toBe(2);
    expect(fake.state.persistedRows).toHaveLength(1);
    expect(fake.state.persistedRows[0]).toMatchObject({ source_hash: event.sourceHash });
    expect(readSyncState(dir).lastPushedSeq).toBe(1);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("keeps deploy-behind compatibility when skill_attribution_events is absent", async () => {
    const mirror = new MirrorSnapshotStore(createEmptyDataset(), dir);
    appendOneAttributionRecord(mirror);
    const fake = createAttributionSupabaseClient(() => ({
      error: { code: "PGRST205", message: "Could not find the table 'skill_attribution_events' in the schema cache" }
    }));
    const target = new SupabaseHubStore(createEmptyDataset(), {
      url: "http://127.0.0.1:1",
      serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
      client: fake.client
    });

    const result = await drainOutbox(dir, target, () => target.flush());

    expect(result).toMatchObject({ deferred: false, pushed: 1, lastSeq: 1 });
    expect(fake.state.attempts).toBe(1);
    expect(fake.state.persistedRows).toHaveLength(0);
    expect(readOutboxRecords(dir)).toHaveLength(0);
  });

  it("captures closeout outcome + attribution events and replays them idempotently into a fresh store", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const skill = firstScopedSkill(mirror);
    const slug = slugifySkillName(skill.name);
    const sessionId = "sess_skill_events_outbox";

    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: [skill.name],
      skillOutcomes: [{ slug, outcome: "helped" }]
    });
    expect(evaluation.skillOutcomeSummary?.applied.map((item) => item.slug)).toContain(slug);
    persistHookEvaluationOnHostStore({
      store: mirror,
      evaluation,
      ...SCOPE,
      sessionId,
      loadedSkillNames: [skill.name]
    });

    const methods = readOutboxRecords(dir).map((record) => record.method);
    expect(methods).toContain("appendSkillOutcomeEvent");
    expect(methods).toContain("appendSkillAttributionEvent");

    const target = new InMemoryHubStore(createEmptyDataset());
    const first = await drainOutbox(dir, target);
    expect(first.deferred).toBe(false);

    const outcomes = target.snapshot().skillOutcomeEvents.filter((event) => event.skillId === skill.id);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ outcome: "helped", sessionId, inferred: false });

    const attribution = target.snapshot().skillAttributionEvents.filter((event) => event.skillId === skill.id);
    const application = attribution.find((event) => event.eventKind === "application");
    expect(application).toMatchObject({
      evidenceClass: "self_report",
      sourceKind: "self_report",
      metadata: expect.objectContaining({ intent: "closeout-declared", evidenceModel: "v2" })
    });
    // No citation in the verdict -> the outcome stays an honest self-report.
    const outcome = attribution.find((event) => event.eventKind === "verified_outcome");
    expect(outcome).toMatchObject({ evidenceClass: "self_report", polarity: "positive" });

    // Replay is a no-op: high-water mark advances, nothing duplicates.
    const second = await drainOutbox(dir, target);
    expect(second.pushed).toBe(0);
    expect(target.snapshot().skillOutcomeEvents.filter((event) => event.skillId === skill.id)).toHaveLength(1);
    expect(readSyncState(dir).lastPushedSeq).toBe(first.lastSeq);
  });

  it("carries a citation-upgraded outcome through the outbox when the verdict cites a same-session executed receipt", async () => {
    const mirror = new MirrorSnapshotStore(createDemoDataset(), dir);
    const skill = firstScopedSkill(mirror);
    const slug = slugifySkillName(skill.name);
    const sessionId = "sess_skill_events_cited";

    const workReceipt = mirror.appendReceipt(createReceipt({
      workspaceId: SCOPE.workspaceId,
      projectId: SCOPE.projectId,
      actorId: SCOPE.actorId,
      sessionId,
      toolName: "github.push_branch",
      riskLevel: "write",
      status: "executed",
      input: { branch: "main" }
    }));
    // Evidence model v2: the 0.9 upgrade requires an application event PRIOR to the closeout
    // (a closeout-manufactured application cannot license its own citation), so the outbox
    // carriage this test pins needs a legitimate prior checkpoint.
    mirror.appendSkillAttributionEvent(createSkillApplicationAttributionEvent({
      skill,
      sourceKind: "hub_use_skill",
      actorId: SCOPE.actorId,
      sessionId,
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      intent: "Apply the skill before closeout"
    }));

    const evaluation = evaluateHookEvent(mirror.snapshot(), {
      ...SCOPE,
      sessionId,
      eventName: "Stop",
      loadedSkillNames: [skill.name],
      skillOutcomes: [{ slug, outcome: "helped", receiptIds: [workReceipt.id] }]
    });
    persistHookEvaluationOnHostStore({
      store: mirror,
      evaluation,
      ...SCOPE,
      sessionId,
      loadedSkillNames: [skill.name]
    });

    const target = new InMemoryHubStore(createEmptyDataset());
    await drainOutbox(dir, target);

    const upgraded = target.snapshot().skillAttributionEvents.find(
      (event) => event.skillId === skill.id && event.eventKind === "verified_outcome"
    );
    expect(upgraded).toMatchObject({
      evidenceClass: "environment_receipt",
      polarity: "positive",
      receiptIds: [workReceipt.id],
      metadata: expect.objectContaining({ evidenceModel: "v2", upgradedFrom: "self_report" })
    });
  });
});
