import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildHybridRetrievalViewerArgs,
  buildSearchableRecords,
  clearRetrievalCache,
  retrieveForContext,
  type RetrievalResult
} from "../src/retrieval.js";
import { createResourceMarking } from "../src/sharing.js";
import type { ResourceViewer } from "../src/sharing.js";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import type { ContextBundleInput, HubDataset } from "../src/types.js";

// Defense-in-depth gate for hybrid_retrieve_embeddings (20260531000400). The RPC runs over the
// service-role/BYPASSRLS connection, so the per-viewer ACL is enforced by passing the resolved
// viewer down as explicit args (can_read_resource_as_viewer). buildHybridRetrievalViewerArgs is
// the pure TS half — it must replicate visibility.ts `viewerIsPrivileged` exactly, because if it
// under-reports privilege the DB would drop rows the TS gate allows and silently starve recall.

const here = dirname(fileURLToPath(import.meta.url));

function viewer(overrides: Partial<ResourceViewer> = {}): ResourceViewer {
  return { workspaceId: "ws_demo", ...overrides };
}

describe("buildHybridRetrievalViewerArgs", () => {
  it("always requests read permission (retrieval never needs raw-io)", () => {
    expect(buildHybridRetrievalViewerArgs(viewer()).arg_viewer_required_permission).toBe("read");
    expect(
      buildHybridRetrievalViewerArgs(viewer({ role: "owner" })).arg_viewer_required_permission
    ).toBe("read");
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["operator", false],
    ["viewer", false]
  ] as const)("marks role %s as privileged=%s (mirrors viewerIsPrivileged)", (role, privileged) => {
    expect(buildHybridRetrievalViewerArgs(viewer({ role })).arg_viewer_privileged).toBe(privileged);
  });

  it("treats an undefined role as not privileged", () => {
    expect(buildHybridRetrievalViewerArgs(viewer()).arg_viewer_privileged).toBe(false);
  });

  it("honours adminOptIn even for a non-privileged role", () => {
    expect(
      buildHybridRetrievalViewerArgs(viewer({ role: "viewer", adminOptIn: true })).arg_viewer_privileged
    ).toBe(true);
    expect(
      buildHybridRetrievalViewerArgs(viewer({ adminOptIn: true })).arg_viewer_privileged
    ).toBe(true);
  });

  it("coalesces a missing owner and project to null (never undefined for the RPC)", () => {
    const args = buildHybridRetrievalViewerArgs(viewer());
    expect(args.arg_viewer_owner_id).toBeNull();
    expect(args.arg_viewer_project_id).toBeNull();
  });

  it("passes through owner, project, and crew ids", () => {
    const args = buildHybridRetrievalViewerArgs(
      viewer({ ownerId: "user_avenox", projectId: "proj_serai", crewIds: ["crew_a", "crew_b"] })
    );
    expect(args.arg_viewer_owner_id).toBe("user_avenox");
    expect(args.arg_viewer_project_id).toBe("proj_serai");
    expect(args.arg_viewer_crew_ids).toEqual(["crew_a", "crew_b"]);
  });

  it("defaults crew ids to an empty array when the viewer has none", () => {
    expect(buildHybridRetrievalViewerArgs(viewer()).arg_viewer_crew_ids).toEqual([]);
  });
});

// --- migration + store contract (offline; mirrors schema-contract.test.ts's parsing) --------

const migrationsDir = join(here, "..", "..", "..", "supabase", "migrations");
const allSql = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(join(migrationsDir, name), "utf8"))
  .join("\n")
  .toLowerCase();
const viewerAclSql = readFileSync(
  join(migrationsDir, "20260531000400_hybrid_retrieval_viewer_acl.sql"),
  "utf8"
).toLowerCase();
const latestViewerAclSql = [
  ...allSql.matchAll(/create or replace function public\.can_read_resource_as_viewer\([\s\S]*?\)\s*returns boolean[\s\S]*?\$\$([\s\S]*?)\$\$/g)
].at(-1)?.[1] ?? "";
const storeSrc = readFileSync(join(here, "..", "src", "supabase-store.ts"), "utf8");
const retrievalRuntimeSrc = readFileSync(join(here, "..", "src", "supabase", "retrieval-runtime.ts"), "utf8");
const governedSrc = storeSrc + "\n" + retrievalRuntimeSrc;
const sqlHelperSrc = readFileSync(join(here, "..", "src", "retrieval", "sql.ts"), "utf8");
const recordsSrc = readFileSync(join(here, "..", "src", "retrieval", "records.ts"), "utf8");

const NEW_SIGNATURE =
  "public.hybrid_retrieve_embeddings( text, vector, uuid, uuid, integer, integer, jsonb, uuid, uuid, boolean, uuid[], text )";
const OLD_SIGNATURE = "public.hybrid_retrieve_embeddings( text, vector, uuid, uuid, integer, integer, jsonb )";

describe("schema contract: viewer-aware hybrid retrieval RPC", () => {
  const flat = allSql.replace(/\s+/g, " ");

  it("defines a viewer-parameterized resource predicate", () => {
    expect(viewerAclSql).toContain("create or replace function public.can_read_resource_as_viewer");
  });

  it("retires the old 7-arg RPC so no un-gated overload survives", () => {
    expect(flat.replace(/\s+/g, " ")).toContain(`drop function if exists ${OLD_SIGNATURE}`);
  });

  it("locks the new 12-arg RPC to the service role", () => {
    const flatSig = flat.replace(/\s+/g, " ");
    expect(flatSig).toContain(`revoke execute on function ${NEW_SIGNATURE} from public, anon, authenticated`);
    expect(flatSig).toContain(`grant execute on function ${NEW_SIGNATURE} to service_role`);
  });

  it("applies the viewer predicate inside the RPC body, keyed on the persisted acl metadata", () => {
    expect(viewerAclSql).toContain("source_metadata ->> 'aclresourcekind'");
    expect(viewerAclSql).toContain("can_read_resource_as_viewer(");
  });

  it("binds explicit grants to the target resource workspace in the latest viewer predicate", () => {
    expect(latestViewerAclSql).toContain("where grant_row.workspace_id = target_workspace_id");
    expect(latestViewerAclSql).toContain("grant_row.grantee_workspace_id = viewer_workspace_id");
  });

  it("lets rows without an acl resource key through (TS re-gates them — no recall starvation)", () => {
    expect(viewerAclSql).toContain("coalesce(weighted_embeddings.source_metadata ->> 'aclresourcekind', '') = ''");
  });
});

describe("store contract: viewer args + write-path enrichment", () => {
  it("resolves the viewer and passes the viewer args at every governed RPC call site (no un-gated site)", () => {
    expect(governedSrc).toContain("resolveResourceViewer(");
    expect(governedSrc).toContain("resolveResourceViewerByOwner(");
    // Invariant: no hybrid_retrieve_embeddings invocation is left un-gated — NOT a fixed count.
    // Every `callHybridRetrievalRpc({...})` site must spread the resolved viewer args. Pinning the
    // literal (was 2) rotted the moment the context pgvector path (retrieveContextViaPgvector)
    // became a 3rd governed call site, so tie the spreads to the invocation count: a NEW governed
    // site stays green, an un-gated one fails.
    const rpcInvocationCount = governedSrc.split("await callHybridRetrievalRpc(").length - 1;
    const viewerArgSpreadCount = governedSrc.split("...buildHybridRetrievalViewerArgs(viewer)").length - 1;
    expect(rpcInvocationCount).toBeGreaterThanOrEqual(2);
    expect(viewerArgSpreadCount).toBe(rpcInvocationCount);
  });

  it("persists the acl join key (aclResourceKind/aclResourceId) at embedding-write time", () => {
    // The store stamps via the single retrievalRecordAclStamp helper (records.ts), so the
    // ACL join key has one source of truth pinned by the no-silent-unstamp contract test.
    // Pin BOTH the call site (store spreads the stamp) and the helper body (it writes the
    // exact keys) so the join key cannot silently move or change shape.
    expect(governedSrc).toContain("...(retrievalRecordAclStamp(record) ?? {})");
    expect(recordsSrc).toContain("aclResourceKind: record.resourceKind");
    expect(recordsSrc).toContain("aclResourceId: record.resourceId ?? record.sourceId");
  });

  it("declares the five viewer args the RPC expects", () => {
    for (const arg of [
      "arg_viewer_owner_id",
      "arg_viewer_project_id",
      "arg_viewer_privileged",
      "arg_viewer_crew_ids",
      "arg_viewer_required_permission"
    ]) {
      expect(sqlHelperSrc, arg).toContain(arg);
    }
  });
});

// --- fallback arm: per-viewer audience enforcement ---------------------------------------------
//
// VERDICT (investigation, 2026-07-02): NOT a live leak. The premise that the in-memory fallback
// arm "filters workspace/project scope only — NO per-viewer audience filtering" is STALE — it
// describes PRD §4 pre-M1 state. The M1 (R1) fix landed: buildSearchableRecords resolves the
// viewer once and applies recordIsAudienceReadable as its FINAL filter
// (packages/core/src/retrieval/records.ts:553-556). That single choke point is shared by BOTH
// retrieval arms:
//   - in-memory:  retrieveForContext            -> buildSearchableRecords (engine.ts:1021)
//   - pgvector:   retrieveForContextFromSqlRows -> buildSearchableRecords (engine.ts:900)
// The task-named "degrade path" (supabase-store.ts:6063) degrades a failed hybrid_retrieve_embeddings
// RPC to `retrieveForContext(this.dataset, input)` over the SERVICE-ROLE-WIDE hydrated dataset —
// which DOES hold other seats' seat-private rows — but the viewer resolved from `input.actorId`
// (the enrolled agent actor) gates them out at records.ts:556 before they can be ranked or emitted.
// Downstream consumers (context/bundle.ts retrieval.items/citations, harness.ts
// renderRelevantWorkspaceDocumentsBlock / promptDocumentCandidates -> bundle.items) trust the
// already-filtered items and correctly do NOT re-gate. So these are LEAK GUARDS: they pin the
// enforcement so the two arms cannot drift back to the pre-M1 leak. Cross-section hydration
// consistency is covered separately in hydration-degrade.test.ts: when documents and
// resourceAudience are refreshed together, a degraded audience facet keeps document rows
// last-known-good instead of pairing fresh documents with stale ACL bindings.

const WS = "ws_demo";
const PROJ = "proj_serai";

// ws_demo membership (createDemoDataset): user_avenox = owner (privileged), user_ayse = editor,
// user_reader = viewer. agent_readonly is owned by user_reader (non-privileged) — the outside
// viewer. agent_claude_code is owned by user_avenox (privileged) — the always-sees-it control.
function addAyseAgent(dataset: HubDataset): void {
  dataset.actors.push({
    id: "agent_ayse",
    workspaceId: WS,
    projectId: PROJ,
    ownerId: "user_ayse",
    surface: "cli",
    label: "Ayse Agent",
    runtimeFamily: "coding-agent",
    connectionMode: "cli",
    capabilities: ["context-read", "receipt-write"],
    displayName: "Ayse Agent"
  });
}

// Distinctive token so the doc/memory reliably rank into the item window for a viewer who is
// allowed to see them, isolating the ACL differential from ranking noise in the demo corpus.
const ANCHOR = "Zephyr";
const SEAT_PRIVATE_DOC_BODY = `Secret ${ANCHOR} launch metrics and treasury runway for the token sale vesting cliff.`;
const SEAT_PRIVATE_MEMORY_ID = "memory_ayse_private_zephyr";

function seedFallbackDataset(): { store: InMemoryHubStore; docId: string } {
  const dataset = createDemoDataset();
  addAyseAgent(dataset);
  // A second shareable kind (memory) marked seat-private to user_ayse via an explicit binding,
  // so the gate is exercised beyond the document write path that auto-creates its marking.
  dataset.memories.push({
    id: SEAT_PRIVATE_MEMORY_ID,
    workspaceId: WS,
    projectId: PROJ,
    scope: "project",
    namespace: "private",
    subject: `${ANCHOR} treasury`,
    content: `Secret ${ANCHOR} treasury runway numbers for the token sale.`,
    source: "agent",
    confidence: 1,
    createdAt: "2026-06-01T00:00:00.000Z"
  });
  dataset.resourceMarkings.push(
    createResourceMarking({
      workspaceId: WS,
      resourceKind: "memory",
      resourceId: SEAT_PRIVATE_MEMORY_ID,
      audience: "seat-private",
      seatOwnerId: "user_ayse",
      projectId: PROJ,
      createdBy: "user_ayse",
      now: "2026-06-01T00:00:00.000Z"
    })
  );
  const store = new InMemoryHubStore(dataset);
  // Ayse's agent writes a seat-private doc -> marking { audience: "seat-private", seatOwnerId: "user_ayse" }.
  const created = store.upsertDocument({
    workspaceId: WS,
    projectId: PROJ,
    actorId: "agent_ayse",
    path: "notes/ayse-private.md",
    title: "Ayse Private",
    content: `# Ayse Private\n\n${SEAT_PRIVATE_DOC_BODY}`
  });
  return { store, docId: created.document.id };
}

function scopeInput(actorId: string): ContextBundleInput {
  return {
    workspaceId: WS,
    projectId: PROJ,
    actorId,
    surface: "cli",
    task: `${ANCHOR} launch metrics treasury runway`,
    forceRefresh: true
  };
}

function docChunkIds(store: InMemoryHubStore, docId: string): Set<string> {
  const snapshot = store.snapshot();
  const document = snapshot.documents.find((item) => item.id === docId);
  if (!document) throw new Error("expected the seeded seat-private document in the snapshot");
  return new Set(
    snapshot.documentChunks
      .filter((chunk) => chunk.documentId === docId && chunk.revisionId === document.currentRevisionId)
      .map((chunk) => chunk.id)
  );
}

// A doc leaks if any retrieval item OR citation references one of its chunks (sourceId), tags the
// documentId, or carries its distinctive body; a memory leaks if the item's sourceId is its id.
function retrievalExposesDoc(result: RetrievalResult, docId: string, chunkIds: Set<string>): boolean {
  const inItems = result.items.some(
    (item) =>
      chunkIds.has(item.sourceId) ||
      item.metadata?.documentId === docId ||
      item.content.includes(ANCHOR)
  );
  const inCitations = result.citations.some((citation) => chunkIds.has(citation.sourceId));
  return inItems || inCitations;
}

function retrievalExposesMemory(result: RetrievalResult): boolean {
  return result.items.some((item) => item.sourceId === SEAT_PRIVATE_MEMORY_ID);
}

describe("in-memory fallback arm (retrieveForContext) enforces per-viewer audience", () => {
  describe("buildSearchableRecords is the shared choke point (records.ts:553-556)", () => {
    it("drops a seat-private document + memory for a viewer outside the audience", () => {
      const { store, docId } = seedFallbackDataset();
      const records = buildSearchableRecords(store.snapshot(), scopeInput("agent_readonly"));
      expect(records.some((record) => record.resourceId === docId)).toBe(false);
      expect(records.some((record) => record.resourceId === SEAT_PRIVATE_MEMORY_ID)).toBe(false);
    });

    it("keeps them for the owning seat (agent_ayse)", () => {
      const { store, docId } = seedFallbackDataset();
      const records = buildSearchableRecords(store.snapshot(), scopeInput("agent_ayse"));
      expect(records.some((record) => record.resourceId === docId)).toBe(true);
      expect(records.some((record) => record.resourceId === SEAT_PRIVATE_MEMORY_ID)).toBe(true);
    });

    it("keeps them for a privileged workspace-owner agent (privileged fallback)", () => {
      const { store, docId } = seedFallbackDataset();
      const records = buildSearchableRecords(store.snapshot(), scopeInput("agent_claude_code"));
      expect(records.some((record) => record.resourceId === docId)).toBe(true);
      expect(records.some((record) => record.resourceId === SEAT_PRIVATE_MEMORY_ID)).toBe(true);
    });
  });

  describe("end-to-end retrieveForContext (the RPC-degrade fallback entry point)", () => {
    it("LEAK GUARD: an outside viewer never receives the seat-private doc/memory in items or citations", () => {
      const { store, docId } = seedFallbackDataset();
      const chunkIds = docChunkIds(store, docId);
      clearRetrievalCache();

      const asReader = retrieveForContext(store.snapshot(), scopeInput("agent_readonly"));
      expect(retrievalExposesDoc(asReader, docId, chunkIds)).toBe(false);
      expect(retrievalExposesMemory(asReader)).toBe(false);
    });

    it("still serves the seat-private doc + memory to the owning seat (recall not starved)", () => {
      const { store, docId } = seedFallbackDataset();
      const chunkIds = docChunkIds(store, docId);
      clearRetrievalCache();

      const asAyse = retrieveForContext(store.snapshot(), scopeInput("agent_ayse"));
      expect(retrievalExposesDoc(asAyse, docId, chunkIds)).toBe(true);
      expect(retrievalExposesMemory(asAyse)).toBe(true);
    });

    it("differentially gates the SAME query/dataset by viewer only (audience is the sole variable)", () => {
      const { store, docId } = seedFallbackDataset();
      const chunkIds = docChunkIds(store, docId);
      const dataset = store.snapshot();

      clearRetrievalCache();
      const reader = retrieveForContext(dataset, scopeInput("agent_readonly"));
      clearRetrievalCache();
      const owner = retrieveForContext(dataset, scopeInput("agent_ayse"));

      expect(retrievalExposesDoc(owner, docId, chunkIds)).toBe(true);
      expect(retrievalExposesDoc(reader, docId, chunkIds)).toBe(false);
    });
  });
});
