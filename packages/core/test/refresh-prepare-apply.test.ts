import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createKeyRecord, decryptPayload, encryptPayload } from "../src/encryption.js";
import { createDemoDataset } from "../src/fixtures.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import {
  applyPreparedHubRefresh,
  prepareHubDatasetRefresh,
  refreshHubDataset
} from "../src/supabase/refresh.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import type { RefreshHandle } from "../src/supabase-store.js";
import type { HubDataset } from "../src/types.js";

const TEST_SERVICE_KEY = "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx";

function makeOfflineRefreshStore() {
  const seed = createDemoDataset();
  const workspace = seed.workspaces[0]!;
  const projectA = seed.projects[0]!;
  const projectB = {
    ...projectA,
    id: "00000000-0000-4000-8000-0000000000b2",
    slug: `${projectA.slug}-b`,
    name: `${projectA.name} B`
  };
  seed.projects.push(projectB);
  const makeDocument = (
    projectId: string,
    id: string,
    label: string
  ): HubDataset["documents"][number] => ({
    id,
    workspaceId: workspace.id,
    projectId,
    scope: "project",
    contextSourceId: "00000000-0000-4000-8000-0000000000c1",
    sourceUri: `file:///${label}.md`,
    path: `${label}.md`,
    title: label,
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: id,
    currentVersion: 1,
    contentHash: `hash-${label}`,
    metadata: {},
    createdBy: projectA.ownerId,
    updatedBy: projectA.ownerId,
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
    lastIndexedAt: "2026-08-27T00:00:00.000Z"
  });
  const documentA = makeDocument(projectA.id, "00000000-0000-4000-8000-0000000000a1", "doc-a");
  const documentB = makeDocument(projectB.id, "00000000-0000-4000-8000-0000000000b1", "doc-b");
  seed.documents = [documentA];
  const toDocumentRow = (document: HubDataset["documents"][number]) => ({
    id: document.id,
    workspace_id: document.workspaceId,
    project_id: document.projectId,
    scope: document.scope,
    context_source_id: document.contextSourceId,
    source_uri: document.sourceUri,
    path: document.path,
    title: document.title,
    mime_type: document.mimeType,
    kind: document.kind,
    status: document.status,
    current_revision_id: document.currentRevisionId,
    current_version: document.currentVersion,
    content_hash: document.contentHash,
    metadata: document.metadata,
    created_by: document.createdBy,
    updated_by: document.updatedBy,
    created_at: document.createdAt,
    updated_at: document.updatedAt,
    last_indexed_at: document.lastIndexedAt
  });
  const documentsByProject = new Map([
    [projectA.id, [toDocumentRow(documentA)]],
    [projectB.id, [toDocumentRow(documentB)]]
  ]);
  const toRunEventRow = (event: HubDataset["runEvents"][number]) => ({
    id: event.id,
    workspace_id: event.workspaceId,
    project_id: event.projectId ?? null,
    scope: event.scope,
    run_id: event.runId,
    sequence: event.sequence,
    session_id: event.sessionId ?? null,
    actor_id: event.actorId ?? null,
    surface: event.surface ?? null,
    event_type: event.eventType,
    status: event.status ?? null,
    title: event.title ?? null,
    safe_payload: event.safePayload,
    payload_ref: event.payloadRef ?? null,
    risk: event.risk ?? null,
    sensitivity: event.sensitivity ?? null,
    tool_name: event.toolName ?? null,
    receipt_id: event.receiptId ?? null,
    approval_id: event.approvalId ?? null,
    policy_decision_event_id: event.policyDecisionEventId ?? null,
    hook_event_id: event.hookEventId ?? null,
    war_room_event_id: event.warRoomEventId ?? null,
    context_snapshot_id: event.contextSnapshotId ?? null,
    contract_hash: event.contractHash ?? null,
    state_hash: event.stateHash ?? null,
    idempotency_key: event.idempotencyKey ?? null,
    occurred_at: event.occurredAt,
    metadata: event.metadata ?? {}
  });
  let runEventRows = seed.runEvents.map(toRunEventRow);
  const extraTableRows = new Map<string, unknown[]>();
  let reads = 0;
  const tableReads: string[] = [];
  let rejectReads = false;

  const client = {
    from(table: string) {
      reads += 1;
      tableReads.push(table);
      let maybeSingle = false;
      const filters = new Map<string, unknown>();
      const base: Record<PropertyKey, unknown> = {
        eq: (column: string, value: unknown) => {
          filters.set(column, value);
          return proxy;
        },
        or: (expression: string) => {
          const projectMatch = expression.match(/(?:^|,)project_id\.eq\.([^,]+)/);
          if (projectMatch) filters.set("project_id", projectMatch[1]);
          return proxy;
        },
        maybeSingle: () => {
          maybeSingle = true;
          return proxy;
        },
        then: (
          onFulfilled: (value: unknown) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) => {
          if (rejectReads) return Promise.reject(new Error("read during apply")).then(onFulfilled, onRejected);
          let row: unknown;
          if (maybeSingle) {
            const resolvedProject = seed.projects.find((candidate) =>
              candidate.workspaceId === filters.get("workspace_id") &&
              (candidate.id === filters.get("id") || candidate.slug === filters.get("slug"))
            );
            row = table === "workspaces"
              ? { id: workspace.id, owner_id: workspace.ownerId, slug: workspace.slug }
              : table === "projects" && resolvedProject
                ? { id: resolvedProject.id, owner_id: resolvedProject.ownerId, slug: resolvedProject.slug }
                : null;
          } else {
            row = table === "documents"
              ? documentsByProject.get(String(filters.get("project_id"))) ?? []
              : table === "run_events"
                ? runEventRows.filter((event) =>
                    filters.get("run_id") === undefined || event.run_id === filters.get("run_id")
                  )
              : extraTableRows.get(table) ?? [];
          }
          return Promise.resolve({ data: row, error: null }).then(onFulfilled, onRejected);
        }
      };
      const proxy = new Proxy(base, {
        get(target, property, receiver) {
          if (property in target) return Reflect.get(target, property, receiver);
          return () => proxy;
        }
      });
      return proxy;
    }
  } as unknown as SupabaseClient;

  const store = new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: TEST_SERVICE_KEY,
    client
  });
  store.snapshot().runEvents = [{
    ...store.snapshot().runEvents[0]!,
    payloadRef: undefined,
    policyDecisionEventId: undefined,
    hookEventId: undefined,
    warRoomEventId: undefined,
    contextSnapshotId: undefined,
    contractHash: undefined,
    stateHash: undefined,
    idempotencyKey: undefined,
    metadata: {}
  }];
  runEventRows = store.snapshot().runEvents.map(toRunEventRow);
  return {
    store,
    ctx: createSupabaseStoreContext(store),
    workspace,
    projectA,
    projectB,
    reads: () => reads,
    tableReads: () => [...tableReads],
    setRunEventRows: (events: HubDataset["runEvents"]) => {
      runEventRows = events.map(toRunEventRow);
    },
    /** Rows every non-point read of `table` returns (tables without a dedicated fake above). */
    setTableRows: (table: string, rows: unknown[]) => {
      extraTableRows.set(table, rows);
    },
    rejectFurtherReads: () => {
      rejectReads = true;
    }
  };
}

function captureCommitError(store: SupabaseHubStore, handle: RefreshHandle): unknown {
  try {
    store.commitRefresh(handle);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("prepared Supabase refresh", () => {
  it("skips the sessions select for a task dialogue kernel refresh, but reads it for a full kernel caller", async () => {
    const fixture = makeOfflineRefreshStore();
    const input = { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id };
    const skipped = await fixture.store.prepareRefresh(input, {
      sections: ["kernel"], requiredSections: ["kernel"], skipSessionWindow: true
    });
    expect(fixture.tableReads()).not.toContain("sessions");
    fixture.store.commitRefresh(skipped);

    const full = await fixture.store.prepareRefresh(input, {
      sections: ["kernel"], requiredSections: ["kernel"]
    });
    expect(fixture.tableReads()).toContain("sessions");
    expect(full.scopeKey).not.toBe(skipped.scopeKey);
  });

  it("fetches without mutating the live dataset, then applies with zero reads", async () => {
    const fixture = makeOfflineRefreshStore();
    const before = structuredClone(fixture.store.snapshot());

    const prepared = await prepareHubDatasetRefresh(fixture.ctx, {}, { sections: ["documents"] });
    const readsAfterPrepare = fixture.reads();

    expect(readsAfterPrepare).toBeGreaterThan(0);
    expect(fixture.store.snapshot()).toEqual(before);
    fixture.rejectFurtherReads();
    const applied = applyPreparedHubRefresh(fixture.ctx, prepared);

    expect(applied).not.toBeInstanceOf(Promise);
    expect(fixture.reads()).toBe(readsAfterPrepare);
    expect(applied).toBe(fixture.store.snapshot());
  });

  it("keeps the composed refresh deep-equal to explicit prepare plus apply", async () => {
    const composed = makeOfflineRefreshStore();
    const phased = makeOfflineRefreshStore();

    await refreshHubDataset(composed.ctx, {}, { sections: ["documents", "memory"] });
    const prepared = await prepareHubDatasetRefresh(
      phased.ctx,
      {},
      { sections: ["documents", "memory"] }
    );
    applyPreparedHubRefresh(phased.ctx, prepared);

    expect(composed.store.snapshot()).toEqual(phased.store.snapshot());
  });

  describe("delayed commit after an intervening commit", () => {
    type PayloadView = {
      dataset: Pick<HubDataset, "documents" | "runEvents">;
      changedKeys: Array<keyof HubDataset>;
    };
    const payloadOf = (prepared: Awaited<ReturnType<typeof prepareHubDatasetRefresh>>) =>
      prepared.payload as unknown as PayloadView;
    const appendLiveRunEvent = (fixture: ReturnType<typeof makeOfflineRefreshStore>) => {
      const baseline = fixture.store.snapshot().runEvents[0]!;
      const liveEvent: HubDataset["runEvents"][number] = {
        ...structuredClone(baseline),
        id: "run_event_intervening_live_append",
        sequence: baseline.sequence + 1,
        title: "intervening live append",
        occurredAt: "2026-08-28T00:00:00.000Z"
      };
      fixture.store.snapshot().runEvents.push(liveEvent);
      return liveEvent;
    };

    it("projects every document row from the delayed handle's scope", async () => {
      const fixture = makeOfflineRefreshStore();
      const handleA = await fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["documents"] }
      );
      const handleB = await fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id, projectId: fixture.projectB.id },
        { sections: ["documents"] }
      );
      const payloadA = payloadOf(handleA.prepared);
      const payloadB = payloadOf(handleB.prepared);

      fixture.store.commitRefresh(handleB);
      expect(fixture.store.snapshot().documents).toEqual(payloadB.dataset.documents);
      expect(fixture.store.snapshot().documents.map((document) => document.title)).toEqual(["doc-b"]);

      fixture.store.commitRefresh(handleA);
      expect(fixture.store.snapshot().documents).toEqual(payloadA.dataset.documents);
      expect(fixture.store.snapshot().documents.map((document) => document.title)).toEqual(["doc-a"]);
    });

    it("preserves a live key that the prepared facet neither rewrote nor changed", async () => {
      const fixture = makeOfflineRefreshStore();
      const handleA = await fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["documents"] }
      );
      const payloadA = payloadOf(handleA.prepared);
      expect(payloadA.changedKeys).not.toContain("skills");

      expect(fixture.store.snapshot().skills.length).toBeGreaterThan(0);
      const liveSkills: HubDataset["skills"] = [];
      fixture.store.snapshot().skills = liveSkills;
      fixture.store.commitRefresh(handleA);

      expect(fixture.store.snapshot().skills).toEqual(liveSkills);
    });

    it("marks a physically rewritten key even when its content equals the baseline", async () => {
      const fixture = makeOfflineRefreshStore();
      const prepared = await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["documents"] }
      );

      expect(payloadOf(prepared).dataset.documents).toStrictEqual(fixture.store.snapshot().documents);
      expect(payloadOf(prepared).changedKeys).toContain("documents");
    });

    it("tracks an equal-content unscoped run-events replacement as physically rewritten", async () => {
      const fixture = makeOfflineRefreshStore();
      fixture.setRunEventRows(structuredClone(fixture.store.snapshot().runEvents));
      const prepared = await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["executionEvents"] }
      );
      const payload = payloadOf(prepared);

      expect(payload.dataset.runEvents).toStrictEqual(fixture.store.snapshot().runEvents);
      expect(payload.changedKeys).toContain("runEvents");
    });

    it("projects an unscoped fetched run-events window over an intervening live append", async () => {
      const fixture = makeOfflineRefreshStore();
      fixture.setRunEventRows(structuredClone(fixture.store.snapshot().runEvents));
      const handle = await fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["executionEvents"] }
      );
      const payload = payloadOf(handle.prepared);
      const liveEvent = appendLiveRunEvent(fixture);

      fixture.store.commitRefresh(handle);

      expect(fixture.store.snapshot().runEvents).toStrictEqual(payload.dataset.runEvents);
      expect(fixture.store.snapshot().runEvents).not.toContainEqual(liveEvent);
    });

    it("keeps run-scoped equal-content merges non-authoritative across a delayed commit", async () => {
      const fixture = makeOfflineRefreshStore();
      fixture.setRunEventRows(structuredClone(fixture.store.snapshot().runEvents));
      const runId = fixture.store.snapshot().runEvents[0]!.runId;
      const handle = await fixture.store.prepareRefresh(
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id, runId },
        { sections: ["executionEvents"] }
      );
      const payload = payloadOf(handle.prepared);

      expect(payload.dataset.runEvents).toStrictEqual(fixture.store.snapshot().runEvents);
      expect(payload.changedKeys).not.toContain("runEvents");

      const liveEvent = appendLiveRunEvent(fixture);
      fixture.store.commitRefresh(handle);

      expect(fixture.store.snapshot().runEvents).toStrictEqual([
        ...payload.dataset.runEvents,
        liveEvent
      ]);
    });
  });

  // syncbloat-0923 H2: prepare used to hold two whole-dataset structuredClones (baseline + staged)
  // beside the raw rows, +0.45-0.75 GB on every 120 s daemon refresh. It now copies collections
  // (one pointer per row) and deep-copies only the Skill Forge baseline that apply compares by value.
  describe("collection copies instead of whole-dataset clones", () => {
    type StagedView = {
      dataset: HubDataset;
      changedKeys: Array<keyof HubDataset>;
      baselineSkillForgeObservations: HubDataset["skillForgeObservations"];
    };
    const stagedOf = (prepared: Awaited<ReturnType<typeof prepareHubDatasetRefresh>>) =>
      prepared.payload as unknown as StagedView;

    function deepFreeze<T>(value: T): T {
      if (value && typeof value === "object" && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
      }
      return value;
    }

    it("shares unchanged rows with the live dataset but never the live collection itself", async () => {
      const fixture = makeOfflineRefreshStore();
      const live = fixture.store.snapshot();
      expect(live.skills.length).toBeGreaterThan(1);

      const staged = stagedOf(await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["documents"] }
      ));

      // A membership edit on the staged collection must never reach live...
      expect(staged.dataset.skills).not.toBe(live.skills);
      // ...but a whole-dataset clone of every untouched row is exactly the cost being removed.
      expect(staged.dataset.skills).toHaveLength(live.skills.length);
      staged.dataset.skills.forEach((skill, index) => expect(skill).toBe(live.skills[index]));
      expect(staged.changedKeys).not.toContain("skills");
    });

    it("keeps a deep Skill Forge baseline so apply still sees observations edited after the read began", async () => {
      const fixture = makeOfflineRefreshStore();
      const live = fixture.store.snapshot();
      expect(live.skillForgeObservations.length).toBeGreaterThan(0);

      const staged = stagedOf(await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["documents"] }
      ));

      expect(staged.baselineSkillForgeObservations).toStrictEqual(live.skillForgeObservations);
      expect(staged.baselineSkillForgeObservations).not.toBe(live.skillForgeObservations);
      staged.baselineSkillForgeObservations.forEach((observation, index) =>
        expect(observation).not.toBe(live.skillForgeObservations[index])
      );
    });

    it("edits only its own copies: a deep-frozen live dataset survives a full prepare that rewrites membership in place", async () => {
      const fixture = makeOfflineRefreshStore();
      const live = fixture.store.snapshot();
      const observationCount = live.skillForgeObservations.length;
      expect(observationCount).toBeGreaterThan(0);
      const before = structuredClone(live);
      // Any in-place write to a live collection or row now throws (test modules run in strict mode).
      deepFreeze(live);

      const staged = stagedOf(await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id }
      ));

      // The fake backend returns an empty authoritative observation window, and membership
      // replacement splices the staged collection in place: that edit landed on the copy.
      expect(staged.dataset.skillForgeObservations).toEqual([]);
      expect(staged.changedKeys).toContain("skillForgeObservations");
      expect(live.skillForgeObservations).toHaveLength(observationCount);
      expect(live).toEqual(before);
    });

    // Review F1 (REVIEW-B): the rows are shared now, so a hydration step that edited a row in place
    // would change the LIVE row before apply, and change detection could not see it (the baseline
    // shares the row). The unscoped prepare above never reaches the id-merge paths; these two do.
    it("replaces, never edits, a live run event when a run-scoped merge fetches a changed copy", async () => {
      const fixture = makeOfflineRefreshStore();
      const live = fixture.store.snapshot();
      const existing = live.runEvents[0]!;
      fixture.setRunEventRows([{ ...structuredClone(existing), title: "changed by the run-scoped read" }]);
      const before = structuredClone(live);
      deepFreeze(live);

      const staged = stagedOf(await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id, runId: existing.runId },
        { sections: ["executionEvents"] }
      ));

      const merged = staged.dataset.runEvents.find((event) => event.id === existing.id);
      expect(merged?.title).toBe("changed by the run-scoped read");
      expect(merged).not.toBe(existing);
      expect(staged.changedKeys).toContain("runEvents");
      expect(live.runEvents[0]).toBe(existing);
      expect(live).toEqual(before);
    });

    it("replaces, never edits, a live run event when delegation replay reloads it by idempotency key", async () => {
      const fixture = makeOfflineRefreshStore();
      const live = fixture.store.snapshot();
      const existing = live.runEvents[0]!;
      const messageId = "00000000-0000-4000-8000-0000000000d1";
      const idempotencyKey = `delegation-question:${messageId}:asked`;
      fixture.setTableRows("delegation_messages", [{
        id: messageId,
        workspace_id: fixture.workspace.id,
        project_id: fixture.projectA.id,
        scope: "project",
        task_id: "00000000-0000-4000-8000-0000000000d2",
        run_id: existing.runId,
        kind: "question",
        status: "open",
        body: "which fixture?",
        options: [],
        safe_body: {},
        metadata: { idempotencyKey: "replayed-question" },
        created_at: "2026-09-23T00:00:00.000Z",
        updated_at: "2026-09-23T00:00:00.000Z"
      }]);
      fixture.setRunEventRows([{ ...structuredClone(existing), idempotencyKey, title: "replayed creation event" }]);
      const before = structuredClone(live);
      deepFreeze(live);

      const staged = stagedOf(await prepareHubDatasetRefresh(
        fixture.ctx,
        { workspaceId: fixture.workspace.id, projectId: fixture.projectA.id },
        { sections: ["executionControl"] }
      ));

      expect(staged.dataset.delegationMessages.map((message) => message.id)).toEqual([messageId]);
      const replayed = staged.dataset.runEvents.find((event) => event.id === existing.id);
      expect(replayed).toMatchObject({ idempotencyKey, title: "replayed creation event" });
      expect(replayed).not.toBe(existing);
      expect(live.runEvents[0]).toBe(existing);
      expect(live).toEqual(before);
    });
  });

  describe("semantic invalidation generations", () => {
    it("rejects an overlapping no-tracker handle before applying its prepared dataset", async () => {
      const fixture = makeOfflineRefreshStore();
      const handle = await fixture.store.prepareRefresh({}, { sections: ["documents"] });
      const liveDocuments: HubDataset["documents"] = [];
      fixture.store.snapshot().documents = liveDocuments;

      fixture.store.invalidateFreshness({ sections: ["documents"] });

      expect(captureCommitError(fixture.store, handle)).toMatchObject({
        code: "stale_refresh_handle",
        invalidatedFacets: ["contextSources", "documents"]
      });
      expect(fixture.store.snapshot().documents).toBe(liveDocuments);
    });

    it("stales all and only handles covered by the knowledge alias without a tracker", async () => {
      const fixture = makeOfflineRefreshStore();
      const [documents, memory, metrics, kernel] = await Promise.all([
        fixture.store.prepareRefresh({}, { sections: ["documents"] }),
        fixture.store.prepareRefresh({}, { sections: ["memory"] }),
        fixture.store.prepareRefresh({}, { sections: ["metrics"] }),
        fixture.store.prepareRefresh({}, { sections: ["kernel"] })
      ]);

      fixture.store.invalidateFreshness({ sections: ["knowledge"] });

      expect(captureCommitError(fixture.store, documents)).toMatchObject({
        code: "stale_refresh_handle",
        invalidatedFacets: ["contextSources", "documents"]
      });
      expect(captureCommitError(fixture.store, memory)).toMatchObject({
        code: "stale_refresh_handle",
        invalidatedFacets: ["memory"]
      });
      expect(captureCommitError(fixture.store, metrics)).toBeUndefined();
      expect(captureCommitError(fixture.store, kernel)).toBeUndefined();
    });

    it("stales only the semantic facet mapped from a table write", async () => {
      const fixture = makeOfflineRefreshStore();
      const [documents, memory, kernel] = await Promise.all([
        fixture.store.prepareRefresh({}, { sections: ["documents"] }),
        fixture.store.prepareRefresh({}, { sections: ["memory"] }),
        fixture.store.prepareRefresh({}, { sections: ["kernel"] })
      ]);

      fixture.store.invalidateFreshness({ tables: ["memories"] });

      expect(captureCommitError(fixture.store, memory)).toMatchObject({
        code: "stale_refresh_handle",
        invalidatedFacets: ["memory"]
      });
      expect(captureCommitError(fixture.store, documents)).toBeUndefined();
      expect(captureCommitError(fixture.store, kernel)).toBeUndefined();
    });

    it("stales every handle that physically planned kernel after explicit kernel invalidation", async () => {
      const fixture = makeOfflineRefreshStore();
      const handles = await Promise.all([
        fixture.store.prepareRefresh({}, { sections: ["documents"] }),
        fixture.store.prepareRefresh({}, { sections: ["metrics"] }),
        fixture.store.prepareRefresh({}, { sections: ["kernel"] })
      ]);

      fixture.store.invalidateFreshness({ sections: ["kernel"] });

      for (const handle of handles) {
        expect(captureCommitError(fixture.store, handle)).toMatchObject({
          code: "stale_refresh_handle",
          invalidatedFacets: ["kernel"]
        });
      }
    });

    it.each([
      ["explicit all", (store: SupabaseHubStore) => store.invalidateFreshness("all")],
      ["unknown-table clear-all", (store: SupabaseHubStore) =>
        store.invalidateFreshness({ tables: ["future_semantic_table"] })]
    ] as const)("stales every no-tracker handle after %s invalidation", async (_label, invalidate) => {
      const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const fixture = makeOfflineRefreshStore();
        const handles = await Promise.all([
          fixture.store.prepareRefresh({}, { sections: ["documents"] }),
          fixture.store.prepareRefresh({}, { sections: ["metrics"] })
        ]);

        invalidate(fixture.store);

        for (const handle of handles) {
          expect(captureCommitError(fixture.store, handle)).toMatchObject({
            code: "stale_refresh_handle"
          });
        }
      } finally {
        warning.mockRestore();
      }
    });
  });
});

describe("encrypted payload hydration (PR #190: PostgREST timestamptz rendering)", () => {
  // encrypted_payloads.expires_at is timestamptz. PostgREST renders it as `...564+00:00`, and as
  // `...:51+00:00` with no fraction for a whole-second instant, while the sealed AAD binds the
  // authored `Date#toISOString()` value. Before the fix the hydrated envelope kept the raw string,
  // decryptPayload's byte-for-byte AAD check failed, and every cold-process approval resume on the
  // Supabase backend reported resume_unreadable.
  const toPayloadRow = (payload: ReturnType<typeof encryptPayload>, expiresAt: string | null) => ({
    id: payload.id,
    workspace_id: payload.workspaceId,
    project_id: payload.projectId ?? null,
    scope: payload.scope,
    resource_type: payload.resourceType,
    resource_id: payload.resourceId ?? null,
    sensitivity: payload.sensitivity,
    key_id: payload.keyId,
    algorithm: payload.algorithm,
    nonce: payload.nonce,
    ciphertext: payload.ciphertext,
    auth_tag: payload.authTag,
    aad: payload.aad,
    content_hash: payload.contentHash,
    created_at: payload.createdAt,
    expires_at: expiresAt
  });

  async function hydrate(systemTime: string, render: (authored: string) => string) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(systemTime));
    try {
      const fixture = makeOfflineRefreshStore();
      const key = createKeyRecord({ workspaceId: fixture.workspace.id, projectId: fixture.projectA.id });
      const plaintext = '{"toolInput":{"mode":"standard"}}';
      const sealed = encryptPayload({
        workspaceId: fixture.workspace.id,
        projectId: fixture.projectA.id,
        resourceType: "tool-invocation-replay",
        plaintext,
        keyRecord: key
      });
      const rendered = render(sealed.expiresAt!);
      expect(rendered).not.toBe(sealed.expiresAt);
      fixture.setTableRows("encrypted_payloads", [toPayloadRow(sealed, rendered)]);
      await refreshHubDataset(fixture.ctx, {}, { sections: ["encryption"] });
      const hydrated = fixture.store.snapshot().encryptedPayloads.find((item) => item.id === sealed.id);
      return { sealed, hydrated, key, plaintext };
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    ["millisecond instant rendered with +00:00", "2026-10-03T10:22:51.564Z", (authored: string) => authored.replace(/Z$/, "+00:00")],
    ["whole-second instant rendered without a fraction", "2026-10-03T10:22:51.000Z", (authored: string) => authored.replace(/\.000Z$/, "+00:00")]
  ])("hydrates a %s back to the authored AAD value and decrypts", async (_label, systemTime, render) => {
    const { sealed, hydrated, key, plaintext } = await hydrate(systemTime, render);
    expect(hydrated?.expiresAt).toBe(sealed.expiresAt);
    expect(decryptPayload(hydrated!, key)).toBe(plaintext);
  });

  it("still rejects a hydrated expires_at that names a different instant than the sealed AAD", async () => {
    // Normalization must not loosen the binding: a tampered column (here: expiry pushed out a day)
    // is a different instant, so it canonicalizes to a different string and the AAD check fails.
    const { hydrated, key } = await hydrate("2026-10-03T10:22:51.564Z", (authored) =>
      new Date(Date.parse(authored) + 86_400_000).toISOString().replace(/Z$/, "+00:00"));
    expect(() => decryptPayload(hydrated!, key)).toThrow(/AAD expiresAt mismatch/);
  });
});
