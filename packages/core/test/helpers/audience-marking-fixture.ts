// Shared fixture for the PRLAND-0923-F10 audience-marking suites.
//
// A PostgREST double that evaluates eq / is / in / keyset `or` / order / limit / range the way the
// server does, so a newest-first windowed read of `resource_scope_bindings` drops exactly the rows
// the live read dropped; a seed where seat A owns four OLD seat-private resources (memory,
// document, skill, receipt) and 1,200 NEWER markings push theirs past a 1,000-row window; and a
// probe that reports, per read path, whether an actor can see seat A's private resources.
import type { SupabaseClient } from "@supabase/supabase-js";
import { vi } from "vitest";
import { buildContextBundle } from "../../src/context.js";
import { listDocumentInventory } from "../../src/documents.js";
import { createDemoDataset } from "../../src/fixtures.js";
import { buildGraphProjection } from "../../src/graph.js";
import { listHubMemories, searchHubMemories } from "../../src/memory.js";
import { createReceipt } from "../../src/receipt.js";
import { isAudienceReadable, resolveResourceViewer, resolveShareTarget } from "../../src/sharing.js";
import { isSkillReadableToActor } from "../../src/skills.js";
import { SupabaseHubStore } from "../../src/supabase-store.js";
import type {
  DocumentRecord,
  DocumentRevision,
  HubDataset,
  ResourceMarking,
  ShareableResourceKind,
  ToolCallReceipt
} from "../../src/types.js";

export const WS = "ws_demo";
export const PROJECT = "proj_serai";
export const SEAT_A_OWNER = "user_ayse"; // editor seat that owns the private resources
export const SEAT_A_ACTOR = "agent_ayse";
export const SEAT_B_ACTOR = "agent_readonly"; // user_reader, viewer: a different seat in the same project
export const WORKSPACE_OWNER_ACTOR = "agent_codex"; // user_avenox, workspace owner
export const OLD = "2026-01-01T00:00:00.000Z";
export const NOW = "2026-09-23T00:00:00.000Z";
export const FILLER_BASE_MS = Date.parse("2026-06-01T00:00:00.000Z");
export const FILLER_COUNT = 1_200; // more newer markings than the old 1,000-row window
export const PRIVATE_IDS = {
  memory: "memory_seat_a_private",
  document: "doc_seat_a_private",
  skill: "skill_seat_a_private",
  receipt: "receipt_seat_a_private"
} as const;
export const FRESH_UNMARKED_MEMORY = "memory_fresh_unmarked";

export type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// PostgREST double: filters + ordering + limit/range evaluated like the server.
// ---------------------------------------------------------------------------

function splitTopLevel(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of expr) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

function compareValues(left: unknown, right: unknown): number {
  const l = String(left);
  const r = String(right);
  const lt = Date.parse(l);
  const rt = Date.parse(r);
  if (/\d{4}-\d{2}-\d{2}T/.test(l) && /\d{4}-\d{2}-\d{2}T/.test(r) && Number.isFinite(lt) && Number.isFinite(rt)) {
    return lt - rt;
  }
  return l < r ? -1 : l > r ? 1 : 0;
}

function compileOrTerm(term: string): (row: Row) => boolean {
  if (term.startsWith("and(") && term.endsWith(")")) {
    const parts = splitTopLevel(term.slice(4, -1)).map(compileOrTerm);
    return (row) => parts.every((part) => part(row));
  }
  const [column, op, ...rest] = term.split(".");
  const value = rest.join(".");
  if (op === "is") {
    if (value !== "null") throw new Error(`fake PostgREST: unsupported is.${value}`);
    return (row) => row[column!] === null || row[column!] === undefined;
  }
  return (row) => {
    const cmp = compareValues(row[column!], value);
    switch (op) {
      case "eq": return cmp === 0;
      case "lt": return cmp < 0;
      case "gt": return cmp > 0;
      case "lte": return cmp <= 0;
      case "gte": return cmp >= 0;
      default: throw new Error(`fake PostgREST: unsupported or() operator ${op}`);
    }
  };
}

export interface FakeDbOptions {
  rows: Record<string, Row[]>;
  failTables?: Record<string, string>;
  queries?: Array<{ table: string; orders: string[]; limit?: number; range?: [number, number]; countRequested?: boolean }>;
  /** PostgREST `db-max-rows`: every response is clipped to this many rows, whatever the limit. */
  maxRows?: number;
  /** Serve no `count` even when `Prefer: count=exact` is asked for. */
  countUnsupported?: boolean;
}

export function makeFakePostgrest(options: FakeDbOptions): SupabaseClient {
  function builder(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let limit: number | undefined;
    let range: [number, number] | undefined;
    let single = false;
    let countRequested = false;
    const run = () => {
      options.queries?.push({ table, orders: orders.map((o) => `${o.column}:${o.ascending ? "asc" : "desc"}`), limit, range, countRequested });
      if (options.failTables?.[table]) return { data: null, error: { message: options.failTables[table] } };
      if (single) {
        if (table === "workspaces") return { data: { id: WS, owner_id: "user_avenox", slug: "northwind" }, error: null };
        if (table === "projects") return { data: { id: PROJECT, workspace_id: WS, owner_id: "user_avenox", slug: "serai" }, error: null };
        return { data: null, error: null };
      }
      let rows = (options.rows[table] ?? []).filter((row) => filters.every((filter) => filter(row)));
      // PostgREST counts the filtered relation (keyset predicate included), before limit/range.
      const count = countRequested && !options.countUnsupported ? rows.length : null;
      if (orders.length) {
        rows = [...rows].sort((left, right) => {
          for (const order of orders) {
            const cmp = compareValues(left[order.column], right[order.column]);
            if (cmp !== 0) return order.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }
      if (range) rows = rows.slice(range[0], range[1] + 1);
      if (limit !== undefined) rows = rows.slice(0, limit);
      if (options.maxRows !== undefined) rows = rows.slice(0, options.maxRows);
      return { data: rows, error: null, count };
    };
    const target: Record<string, unknown> = {
      select: (_columns?: string, selectOptions?: { count?: string }) => {
        countRequested = selectOptions?.count === "exact";
        return proxy;
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return proxy;
      },
      is: (column: string, value: unknown) => {
        if (value !== null) throw new Error("fake PostgREST: only is(col, null) is supported");
        filters.push((row) => row[column] === null || row[column] === undefined);
        return proxy;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return proxy;
      },
      or: (expr: string) => {
        const terms = splitTopLevel(expr).map(compileOrTerm);
        filters.push((row) => terms.some((term) => term(row)));
        return proxy;
      },
      order: (column: string, orderOptions?: { ascending?: boolean }) => {
        orders.push({ column, ascending: orderOptions?.ascending !== false });
        return proxy;
      },
      limit: (value: number) => {
        limit = value;
        return proxy;
      },
      range: (from: number, to: number) => {
        range = [from, to];
        return proxy;
      },
      maybeSingle: () => {
        single = true;
        return proxy;
      },
      single: () => {
        single = true;
        return proxy;
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(run()).then(onFulfilled, onRejected)
    };
    // Any other builder method (abortSignal, ...) is a no-op pass-through: no table this suite
    // serves is filtered by one on the kernel + audience refresh path.
    const proxy: Record<string, unknown> = new Proxy(target, {
      get: (object, key: string) => (key in object ? object[key] : () => proxy)
    });
    return proxy;
  }
  return { from: (table: string) => builder(table) } as unknown as SupabaseClient;
}

// ---------------------------------------------------------------------------
// Fixture: seat A owns four old seat-private resources; 1,200 newer markings push them out of a
// newest-first 1,000-row window.
// ---------------------------------------------------------------------------

function markingRow(input: {
  id: string;
  resourceKind: ShareableResourceKind;
  resourceId: string;
  audience: ResourceMarking["audience"];
  seatOwnerId?: string;
  projectId?: string;
  createdAt: string;
}): Row {
  return {
    id: input.id,
    workspace_id: WS,
    resource_kind: input.resourceKind,
    resource_id: input.resourceId,
    audience: input.audience,
    max_audience: null,
    seat_owner_id: input.seatOwnerId ?? null,
    crew_id: null,
    project_id: input.projectId ?? null,
    created_by: input.seatOwnerId ?? null,
    created_at: input.createdAt,
    updated_at: input.createdAt
  };
}

export function privateMarkingRows(): Row[] {
  return (Object.entries(PRIVATE_IDS) as Array<[ShareableResourceKind, string]>).map(([kind, id], index) =>
    markingRow({
      id: `rsb_private_${kind}`,
      resourceKind: kind,
      resourceId: id,
      audience: "seat-private",
      seatOwnerId: SEAT_A_OWNER,
      projectId: PROJECT,
      createdAt: new Date(Date.parse(OLD) + index).toISOString()
    })
  );
}

export function fillerMarkingRows(count = FILLER_COUNT): Row[] {
  return Array.from({ length: count }, (_, index) => markingRow({
    id: `rsb_filler_${String(index).padStart(5, "0")}`,
    resourceKind: "document",
    resourceId: `doc_filler_${index}`,
    audience: "workspace-shared",
    createdAt: new Date(FILLER_BASE_MS + index * 1000).toISOString()
  }));
}

export function seedWithSeatAPrivateResources(): HubDataset {
  const seed = createDemoDataset();
  const template = seed.actors.find((actor) => actor.id === SEAT_B_ACTOR)!;
  seed.actors.push({ ...structuredClone(template), id: SEAT_A_ACTOR, ownerId: SEAT_A_OWNER, displayName: "Ayse's agent" });

  const memoryTemplate = seed.memories.find((memory) => memory.scope === "project")!;
  seed.memories.push({
    ...structuredClone(memoryTemplate),
    id: PRIVATE_IDS.memory,
    subject: "seat a private roadmap",
    content: "seat a private roadmap note: acquisition target shortlist",
    createdAt: OLD
  });
  seed.memories.push({
    ...structuredClone(memoryTemplate),
    id: FRESH_UNMARKED_MEMORY,
    subject: "fresh shared note",
    content: "fresh shared note written after the marking horizon",
    createdAt: "2026-06-20T00:00:00.000Z"
  });

  const document: DocumentRecord = {
    id: PRIVATE_IDS.document,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    sourceUri: "serai://test/seat-a-private.md",
    path: "notes/seat-a-private.md",
    title: "Seat A private plan",
    mimeType: "text/markdown",
    kind: "markdown",
    status: "active",
    currentRevisionId: "doc_rev_seat_a_private",
    currentVersion: 1,
    contentHash: "hash_seat_a_private",
    metadata: {},
    createdBy: SEAT_A_ACTOR,
    updatedBy: SEAT_A_ACTOR,
    createdAt: OLD,
    updatedAt: OLD
  };
  const revision: DocumentRevision = {
    id: document.currentRevisionId,
    workspaceId: WS,
    projectId: PROJECT,
    scope: "project",
    documentId: document.id,
    version: 1,
    operation: "create",
    actorId: SEAT_A_ACTOR,
    sourceUri: document.sourceUri,
    path: document.path,
    title: document.title,
    mimeType: document.mimeType,
    kind: document.kind,
    extractionMode: "plain-text",
    content: "# Seat A private plan\n",
    contentHash: document.contentHash,
    byteLength: 22,
    metadata: {},
    createdAt: OLD
  };
  seed.documents.push(document);
  seed.documentRevisions.push(revision);

  const skillTemplate = seed.skills.find((skill) => skill.status === "active" && skill.scope === "project")!;
  seed.skills.push({
    ...structuredClone(skillTemplate),
    id: PRIVATE_IDS.skill,
    name: "seat-a-private-playbook",
    createdAt: OLD,
    updatedAt: OLD
  });

  vi.setSystemTime(OLD);
  const receipt: ToolCallReceipt = createReceipt({
    id: PRIVATE_IDS.receipt,
    workspaceId: WS,
    projectId: PROJECT,
    actorId: SEAT_A_ACTOR,
    toolName: "fixture.private_read",
    riskLevel: "read",
    status: "executed",
    input: { query: "seat a private query" }
  });
  vi.setSystemTime(NOW);
  seed.receipts.push(receipt);
  // The durable marking rows are what the fake database serves; the seed carries none of them so
  // the refreshed snapshot holds exactly what hydration loaded.
  seed.resourceMarkings = [];
  return seed;
}

// Every refresh re-reads the identity kernel, so the double serves the seed's kernel as durable rows.
function kernelRows(seed: HubDataset): Record<string, Row[]> {
  return {
    workspaces: seed.workspaces.map((workspace) => ({
      id: workspace.id,
      owner_id: workspace.ownerId,
      slug: workspace.slug,
      name: workspace.name,
      default_sharing_mode: workspace.defaultSharingMode ?? null,
      settings: workspace.settings ?? {},
      created_at: workspace.createdAt
    })),
    projects: seed.projects.map((project) => ({
      id: project.id,
      workspace_id: project.workspaceId,
      owner_id: project.ownerId,
      slug: project.slug,
      name: project.name,
      about: project.about ?? null,
      created_at: project.createdAt,
      updated_at: project.updatedAt ?? null
    })),
    workspace_members: seed.members.map((member) => ({
      id: member.id,
      workspace_id: member.workspaceId,
      user_id: member.userId ?? null,
      invite_email: null,
      role: member.role,
      status: member.status,
      invited_by: null,
      seat_template_key: null,
      seat_template_id: null,
      created_at: member.createdAt,
      updated_at: null,
      disabled_at: null
    })),
    agent_identities: seed.actors.map((actor) => ({
      id: actor.id,
      workspace_id: actor.workspaceId,
      project_id: actor.projectId ?? null,
      owner_id: actor.ownerId,
      surface: actor.surface,
      label: actor.label,
      runtime_family: actor.runtimeFamily,
      connection_mode: actor.connectionMode,
      capabilities: actor.capabilities,
      display_name: actor.displayName,
      metadata: actor.metadata ?? {},
      created_at: OLD
    }))
  };
}

export function makeStore(seed: HubDataset, db: FakeDbOptions): SupabaseHubStore {
  db.rows = { ...kernelRows(seed), ...db.rows };
  return new SupabaseHubStore(seed, {
    url: "http://127.0.0.1:1",
    serviceRoleKey: "sk-FAKE_TEST_SERVICE_ROLE_xxxxxxxxxxxxxxxxxxxxx",
    client: makeFakePostgrest(db)
  });
}

// ---------------------------------------------------------------------------
// Read-path probe: what can an actor see of seat A's private resources, per path?
// ---------------------------------------------------------------------------

export interface ReadPathVisibility {
  isAudienceReadable: Record<keyof typeof PRIVATE_IDS, boolean>;
  memoryList: boolean;
  memorySearch: boolean;
  contextMemories: boolean;
  contextDocuments: boolean;
  contextSkills: boolean;
  contextReceiptRaw: boolean;
  documentInventoryAgent: boolean;
  documentInventoryWebSession: boolean;
  skillReadable: boolean;
  graphSkillNode: boolean;
  shareTargetWidened: boolean;
}

export function readPathVisibility(dataset: HubDataset, actorId: string): ReadPathVisibility {
  const viewer = resolveResourceViewer(dataset, WS, actorId, { projectId: PROJECT });
  const memory = dataset.memories.find((item) => item.id === PRIVATE_IDS.memory)!;
  const document = dataset.documents.find((item) => item.id === PRIVATE_IDS.document)!;
  const skill = dataset.skills.find((item) => item.id === PRIVATE_IDS.skill)!;
  const receipt = dataset.receipts.find((item) => item.id === PRIVATE_IDS.receipt)!;
  const receiptResource = { id: receipt.id, workspaceId: WS, projectId: PROJECT, scope: "project" as const, createdAt: receipt.startedAt };
  const actor = dataset.actors.find((item) => item.id === actorId)!;
  const bundle = buildContextBundle(dataset, {
    workspaceId: WS,
    projectId: PROJECT,
    actorId,
    surface: actor.surface,
    collectionLimits: { memories: 100, documents: 100, skills: 100, receipts: 100 }
  });
  const bundleReceipt = bundle.receipts.find((item) => item.id === PRIVATE_IDS.receipt);
  const graph = buildGraphProjection(dataset, { workspaceId: WS, projectId: PROJECT }, { viewer });
  const target = resolveShareTarget(dataset, { workspaceId: WS, projectId: PROJECT, resourceKind: "memory", resourceId: memory.id });
  return {
    isAudienceReadable: {
      memory: isAudienceReadable({ dataset, viewer, resource: memory, resourceKind: "memory" }),
      document: isAudienceReadable({ dataset, viewer, resource: document, resourceKind: "document" }),
      skill: isAudienceReadable({ dataset, viewer, resource: skill, resourceKind: "skill" }),
      receipt: isAudienceReadable({ dataset, viewer, resource: receiptResource, resourceKind: "receipt" })
    },
    memoryList: listHubMemories(dataset, { workspaceId: WS, projectId: PROJECT, actorId, limit: 100 })
      .some((item) => item.id === PRIVATE_IDS.memory),
    memorySearch: searchHubMemories(dataset, { workspaceId: WS, projectId: PROJECT, actorId, query: "acquisition target shortlist" })
      .some((hit) => hit.id === PRIVATE_IDS.memory),
    contextMemories: bundle.memories.some((item) => item.id === PRIVATE_IDS.memory),
    contextDocuments: bundle.documents.some((item) => item.id === PRIVATE_IDS.document),
    contextSkills: bundle.skills.some((item) => item.id === PRIVATE_IDS.skill),
    // Envelope redaction strips actorId; a raw/summary receipt keeps it.
    contextReceiptRaw: Boolean(bundleReceipt && "actorId" in bundleReceipt && bundleReceipt.actorId),
    documentInventoryAgent: listDocumentInventory({ dataset, workspaceId: WS, projectId: PROJECT, actorId, surface: actor.surface })
      .documents.some((item) => item.id === PRIVATE_IDS.document),
    // Session-authenticated web reads resolve the viewer from the verified owner id, not a seat.
    documentInventoryWebSession: listDocumentInventory({ dataset, workspaceId: WS, projectId: PROJECT, ownerId: actor.ownerId, surface: "web" })
      .documents.some((item) => item.id === PRIVATE_IDS.document),
    skillReadable: isSkillReadableToActor({ dataset, workspaceId: WS, projectId: PROJECT, actorId, skill }),
    graphSkillNode: graph.nodes.some((node) => node.kind === "skill" && node.entityId === PRIVATE_IDS.skill),
    shareTargetWidened: target.marking.audience !== "seat-private"
  };
}

export const NOTHING_VISIBLE: ReadPathVisibility = {
  isAudienceReadable: { memory: false, document: false, skill: false, receipt: false },
  memoryList: false,
  memorySearch: false,
  contextMemories: false,
  contextDocuments: false,
  contextSkills: false,
  contextReceiptRaw: false,
  documentInventoryAgent: false,
  documentInventoryWebSession: false,
  skillReadable: false,
  graphSkillNode: false,
  shareTargetWidened: false
};
