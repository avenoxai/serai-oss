import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerOwnedStoreDeadlineSignal, callerStoreDeadlineOrigin } from "../src/store/transient-retry.js";
import { createEmptyDataset } from "../src/store.js";
import { SupabaseHubStore } from "../src/supabase-store.js";
import { createSupabaseStoreContext } from "../src/supabase/context.js";
import {
  selectBoundedScratchpadNoteRows, selectCorpusRowsKeyset, selectCreatedCorpusRowsKeyset, selectScratchpadNoteRowsKeyset,
  SKILL_CANDIDATE_HYDRATION_COLUMNS, SKILL_FORGE_CLUSTER_HYDRATION_COLUMNS
} from "../src/supabase/refresh.js";
import { mapSkillRow, persistSkill, persistSkillForgeCluster, readSkillCorpusVectors } from "../src/supabase/repositories/skills.js";
import type { DbRecord } from "../src/supabase/row-mappers.js";
// DB-J integration is deferred by the orchestrator. This suite owns a small fake HTTP origin;
// the shared physical-request budget suites remain the integrator's acceptance gate.
const DB_FIXTURE_URL = "https://corpus-reader.invalid";
const DB_FIXTURE_KEY = "FAKE_TEST_SERVICE_ROLE_KEY";
const DB_NOW = "2026-09-28T00:00:00.000Z";
const DB_SCOPE = { workspaceId: "10000000-0000-4000-8000-000000000001", projectId: "10000000-0000-4000-8000-000000000002" };
interface DbRequest {
  table: string; method: string; offset: number; select: string | null;
  filters: Array<[string, string]>; status: number; rows: number; bytes: number;
}
function summarizeDbRequests(requests: DbRequest[]) {
  return { total: requests.length, rows: requests.reduce((n, r) => n + r.rows, 0), bytes: requests.reduce((n, r) => n + r.bytes, 0) };
}

const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const later = "2026-09-29T00:00:00.000Z";
function cluster(n: number, extra: DbRecord = {}): DbRecord {
  return {
    id: id(n), workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project",
    workflow_fingerprint: `fixture-${n}`, observation_ids: [id(9)], observation_count: 1,
    session_count: 1, actor_ids: [id(8)], signal_kinds: [], centroid_embedding: JSON.stringify(Array(1536).fill(0.123456789)),
    recommended_action: "observe", confidence: 0.5, revision: 1, correction_hash: "correction",
    created_at: DB_NOW, updated_at: DB_NOW, metadata: { actions: [], authoredLesson: "keep" }, ...extra
  };
}
function candidate(n: number, extra: DbRecord = {}): DbRecord {
  return { id: id(n), workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project",
    owner_id: id(10), created_at: DB_NOW, updated_at: DB_NOW,
    name: `skill-${n}`, description: "description", trigger_reason: "test", status: "archived",
    origin: "agent", source_receipt_ids: [], evidence: { evidence: "retain" }, draft_manifest: {},
    draft_content: "body", embedding: JSON.stringify(Array(1536).fill(0.123456789)),
    embedding_metadata: { provider: "test", model: "test", inputVersion: "test", dims: 1536 }, ...extra };
}
function note(n: number, extra: DbRecord = {}): DbRecord {
  return { id: id(n), workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId, scope: "project",
    owner_id: id(10), created_by: id(8), surface: "codex", runtime_family: "codex", kind: "friction",
    status: "open", title: `note-${n}`, body: "Fixture scratchpad evidence", source_receipt_ids: [],
    metadata: { evidence: "retain" }, created_at: DB_NOW, updated_at: DB_NOW, ...extra };
}
function memoryRow(n: number, extra: DbRecord = {}): DbRecord {
  return {
    id: id(n), workspace_id: DB_SCOPE.workspaceId, project_id: DB_SCOPE.projectId,
    created_at: DB_NOW, updated_at: DB_NOW, content: `memory-${n}`, ...extra
  };
}
function split(expression: string): string[] {
  let depth = 0, start = 0;
  const parts: string[] = [];
  for (let i = 0; i < expression.length; i++) {
    if (expression[i] === "(") depth++;
    if (expression[i] === ")") depth--;
    if (expression[i] === "," && depth === 0) { parts.push(expression.slice(start, i)); start = i + 1; }
  }
  return [...parts, expression.slice(start)];
}
function matches(row: DbRecord, expression: string): boolean {
  for (const op of ["and", "or"]) {
    if (expression.startsWith(`${op}(`)) {
      const values = split(expression.slice(op.length + 1, -1)).map((part) => matches(row, part));
      return op === "and" ? values.every(Boolean) : values.some(Boolean);
    }
  }
  const [, key, op, value] = /^(\w+)\.(eq|gt|gte|is|in)\.(.*)$/.exec(expression) ?? [];
  if (!key) throw new Error(`Unsupported fixture filter: ${expression}`);
  if (op === "is") return value === "null" && row[key] === null;
  if (op === "in") return value!.slice(1, -1).split(",").includes(String(row[key]));
  if (op === "eq") return String(row[key]) === value;
  return op === "gt" ? String(row[key]) > value! : String(row[key]) >= value!;
}
function fixture(tables: Record<string, DbRecord[]>, before?: (request: DbRequest, url: URL) => boolean | string | void, latency?: (request: DbRequest) => number | Promise<void>) {
  const requests: DbRequest[] = [];
  const writes: DbRecord[] = [];
  const identities: Record<string, DbRecord[]> = {
    workspaces: [{ id: DB_SCOPE.workspaceId, owner_id: id(10), slug: "corpus", name: "Corpus", settings: {}, created_at: DB_NOW }],
    projects: [{ id: DB_SCOPE.projectId, workspace_id: DB_SCOPE.workspaceId, owner_id: id(10), slug: "corpus", name: "Corpus", created_at: DB_NOW, updated_at: DB_NOW }]
  };
  function respond(request: DbRequest, url: URL): { status?: number; body: unknown } {
    const failure = before?.(request, url);
    if (failure === false || typeof failure === "string") return { status: 400, body: { message: typeof failure === "string" ? failure : "fixture page failure" } };
    if (request.method !== "GET") return { body: null };
    if (!(request.table in tables)) return { body: identities[request.table] ?? [] };
    let rows = tables[request.table]!.filter((row) => [...url.searchParams].every(([key, value]) =>
      ["select", "order", "offset", "limit"].includes(key) || matches(row, key === "or" ? `or${value}` : `${key}.${value}`)));
    const order = (url.searchParams.get("order") ?? "id.asc").split(",");
    rows = rows.slice().sort((a, b) => {
      for (const entry of order) {
        const [key, direction] = entry.split(".");
        const cmp = String(a[key!]).localeCompare(String(b[key!]));
        if (cmp) return direction === "desc" ? -cmp : cmp;
      }
      return 0;
    });
    return { body: rows.slice(request.offset, request.offset + Number(url.searchParams.get("limit") ?? 1000)) };
  }
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const http = new Request(input, init);
    const url = new URL(http.url);
    if (url.origin !== DB_FIXTURE_URL || !url.pathname.startsWith("/rest/v1/")) throw new Error("Unexpected corpus fixture origin");
    const request: DbRequest = {
      table: url.pathname.slice("/rest/v1/".length), method: http.method,
      offset: Number(url.searchParams.get("offset") ?? 0), select: url.searchParams.get("select"),
      filters: [...url.searchParams].filter(([key]) => !["select", "order", "offset", "limit"].includes(key)),
      status: 0, rows: 0, bytes: 0
    };
    requests.push(request);
    const delay = latency?.(request) ?? 0;
    if (delay instanceof Promise) await delay;
    else if (delay) await new Promise<void>((resolve, reject) => {
      const finish = () => { http.signal.removeEventListener("abort", abort); resolve(); };
      const timer = setTimeout(finish, delay);
      const abort = () => {
        clearTimeout(timer);
        http.signal.removeEventListener("abort", abort);
        reject(http.signal.reason);
      };
      http.signal.addEventListener("abort", abort, { once: true });
      if (http.signal.aborted) abort();
    });
    if (http.method === "POST") {
      const payload = JSON.parse(await http.text()) as DbRecord;
      writes.push(payload);
      const old = tables[request.table]?.find((row) => row.id === payload.id);
      if (old) Object.assign(old, payload);
    }
    const reply = respond(request, url);
    if (Array.isArray(reply.body)) {
      let projectedRows = reply.body;
      if (request.select && request.select !== "*") {
        const columns = new Set(request.select.split(","));
        projectedRows = projectedRows.map((row: DbRecord) => Object.fromEntries(Object.entries(row).filter(([key]) => columns.has(key))));
      }
      reply.body = http.headers.get("accept")?.includes("application/vnd.pgrst.object+json")
        ? projectedRows[0] ?? null : projectedRows;
    }
    const body = JSON.stringify(reply.body);
    request.status = reply.status ?? 200;
    request.rows = request.status >= 400 || reply.body === null ? 0 : Array.isArray(reply.body) ? reply.body.length : 1;
    request.bytes = Buffer.byteLength(body);
    return new Response(body, { status: request.status, headers: { "content-type": "application/json" } });
  };
  const client = createClient(DB_FIXTURE_URL, DB_FIXTURE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch }
  });
  const store = new SupabaseHubStore(createEmptyDataset(), { url: DB_FIXTURE_URL, serviceRoleKey: DB_FIXTURE_KEY, client });
  return { requests, reset: () => { requests.length = 0; }, client, store, ctx: createSupabaseStoreContext(store), writes };
}
beforeEach(() => { vi.stubEnv("SERAI_SCHEMA_V2_WRITES", "0"); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(DB_NOW)); });
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("complete corpus keysets", () => {
  it.each(["memories", "facts"] as const)("keeps full hydration stable when an earlier row is deleted and a later row changes: %s", async (table) => {
    const rows = [memoryRow(1), memoryRow(2), memoryRow(3), memoryRow(4)];
    let pages = 0;
    const f = fixture({ [table]: rows }, (request) => {
      if (request.table !== table || ++pages !== 2) return;
      rows.shift();
      rows[1] = { ...rows[1], content: "updated-during-hydration" };
      rows.push(memoryRow(5, { created_at: later }));
    });

    const result = await selectCreatedCorpusRowsKeyset(f.ctx, table, DB_SCOPE.workspaceId, DB_SCOPE.projectId, 2);

    expect(result.map((row) => row.id)).toEqual([id(1), id(2), id(3), id(4), id(5)]);
    expect(result.find((row) => row.id === id(3))?.content).toBe("updated-during-hydration");
    expect(f.requests).toHaveLength(3);
    expect(f.requests.every((request) => request.offset === 0)).toBe(true);
    expect(f.requests.slice(1).every((request) => request.filters.some(([key, value]) =>
      key === "or" && value.includes("created_at.gt.") && value.includes("id.gt.")
    ))).toBe(true);
  });

  it.each(["memories", "facts"] as const)("returns the OFFSET reader's rows in the OFFSET reader's order when created_at ties: %s", async (table) => {
    // Out of id order on purpose, three rows on one timestamp straddling a page boundary, one later.
    const rows = [memoryRow(3), memoryRow(1), memoryRow(5, { created_at: later }), memoryRow(2), memoryRow(4)];
    const f = fixture({ [table]: rows });
    const old = await f.ctx.selectRowsPaged(table, "*", (q) => q.eq("workspace_id", DB_SCOPE.workspaceId)
      .or(`project_id.is.null,project_id.eq.${DB_SCOPE.projectId}`).order("created_at").order("id"), 2);
    const oldCounts = summarizeDbRequests(f.requests);
    f.reset();

    const result = await selectCreatedCorpusRowsKeyset(f.ctx, table, DB_SCOPE.workspaceId, DB_SCOPE.projectId, 2);

    expect(old.map((row) => row.id)).toEqual([id(1), id(2), id(3), id(4), id(5)]);
    expect(result).toEqual(old);
    expect(summarizeDbRequests(f.requests)).toMatchObject({ total: oldCounts.total, rows: oldCounts.rows, bytes: oldCounts.bytes });
    expect(f.requests.every((request) => request.offset === 0)).toBe(true);
  });

  it.each([1, 2, 3, 4, 7] as const)("neither skips nor repeats a row when every row shares one created_at: page size %i", async (pageSize) => {
    const ids = [6, 2, 5, 1, 4, 3].map(id);
    const f = fixture({ memories: ids.map((rowId, n) => ({ ...memoryRow(n), id: rowId })) });

    const result = await selectCreatedCorpusRowsKeyset(f.ctx, "memories", DB_SCOPE.workspaceId, DB_SCOPE.projectId, pageSize);

    expect(result.map((row) => row.id)).toEqual([...ids].sort());
    // A full last page costs one more (empty) read to learn the table is exhausted.
    expect(f.requests).toHaveLength(Math.floor(ids.length / pageSize) + 1);
    expect(f.requests.slice(1).every((request) => request.filters.some(([key, value]) =>
      key === "or" && value.includes(`created_at.gt.${DB_NOW}`) && value.includes(`and(created_at.eq.${DB_NOW},id.gt.`)
    ))).toBe(true);
  });

  it.each(["memories", "facts"] as const)("keeps project and workspace scope on every continuation page: %s", async (table) => {
    const f = fixture({ [table]: [
      memoryRow(1), memoryRow(2, { project_id: null }), memoryRow(3, { project_id: id(99) }),
      memoryRow(4, { workspace_id: id(99) }), memoryRow(5)
    ] });

    const project = await selectCreatedCorpusRowsKeyset(f.ctx, table, DB_SCOPE.workspaceId, DB_SCOPE.projectId, 1);
    expect(project.map((row) => row.id)).toEqual([id(1), id(2), id(5)]);
    const global = await selectCreatedCorpusRowsKeyset(f.ctx, table, DB_SCOPE.workspaceId, undefined, 1);
    expect(global.map((row) => row.id)).toEqual([id(2)]);
  });

  it.each(["skill_candidates", "skill_forge_clusters", "scratchpad_notes"] as const)("matches the old OFFSET corpus across tied timestamps: %s", async (table) => {
    const rows = [cluster(3), cluster(1), cluster(2), cluster(4, { created_at: later, updated_at: later })];
    const f = fixture({ [table]: rows });
    const order = table === "skill_candidates" ? "created_at" : "updated_at";
    const old = await f.ctx.selectRowsPaged(table, "*", (q) => q.eq("workspace_id", DB_SCOPE.workspaceId)
      .or(`project_id.is.null,project_id.eq.${DB_SCOPE.projectId}`).order(order).order("id"), 2);
    const oldCounts = summarizeDbRequests(f.requests);
    f.reset();
    const result = await selectCorpusRowsKeyset(f.ctx, table, "*", DB_SCOPE.workspaceId, DB_SCOPE.projectId, { pageSize: 2 });
    expect(result).toEqual(old);
    expect(summarizeDbRequests(f.requests)).toMatchObject({ total: oldCounts.total, rows: oldCounts.rows, bytes: oldCounts.bytes });
    expect(f.requests.every((r) => r.offset === 0)).toBe(true);
    expect(f.requests.slice(1).every((r) => r.filters.some(([key, value]) => key === "or" && value.includes(`${order}.gt.`) && value.includes("id.gt.")))).toBe(true);
  });

  it.each(["skill_candidates", "skill_forge_clusters"] as const)("isolates project/global and workspace scope: %s", async (table) => {
    const f = fixture({ [table]: [cluster(1), cluster(2, { project_id: null }), cluster(3, { project_id: id(99) }), cluster(4, { workspace_id: id(99) })] });
    const project = await selectCorpusRowsKeyset(f.ctx, table, "*", DB_SCOPE.workspaceId, DB_SCOPE.projectId, { pageSize: 1 });
    expect(project.map((row) => row.id)).toEqual([id(1), id(2)]);
    const global = await selectCorpusRowsKeyset(f.ctx, table, "*", DB_SCOPE.workspaceId, undefined, { pageSize: 1 });
    expect(global.map((row) => row.id)).toEqual([id(2)]);
  });

  it("retains the newest version once when an earlier row moves forward during paging", async () => {
    const rows = [cluster(1), cluster(2), cluster(3)];
    let calls = 0;
    const f = fixture({ skill_forge_clusters: rows }, () => { if (++calls === 2) rows[0] = { ...rows[0], updated_at: later, confidence: 0.9 }; });
    const result = await selectCorpusRowsKeyset(f.ctx, "skill_forge_clusters", "*", DB_SCOPE.workspaceId, DB_SCOPE.projectId, { pageSize: 2 });
    expect(new Set(result.map((row) => row.id)).size).toBe(3);
    expect(result.find((row) => row.id === id(1))).toMatchObject({ updated_at: later, confidence: 0.9 });
  });

  it("rejects page 2 without replacing a previously hydrated facet", async () => {
    let failContinuation = false;
    const f = fixture({ skill_forge_clusters: Array.from({ length: 1001 }, (_, n) => cluster(n)) },
      (request, url) => failContinuation && request.table === "skill_forge_clusters" && url.searchParams.getAll("or").some((v) => v.includes("id.gt.")) ? false : undefined);
    await f.store.refresh(DB_SCOPE, { sections: ["skills"] });
    const previous = structuredClone(f.store.snapshot().skillForgeClusters);
    expect(previous).toHaveLength(1001);
    failContinuation = true;
    await expect(f.store.refresh(DB_SCOPE, { sections: ["skills"] })).rejects.toThrow(/skill_forge_clusters.*fixture page failure/);
    expect(f.store.snapshot().skillForgeClusters).toEqual(previous);
    expect(f.requests.some((r) => r.status === 400)).toBe(true);
  });

  it.each(["query-timeout", "caller-cancellation", "optional-hydration-budget"] as const)(
    "preserves deadline provenance on a failed continuation: %s", async (winner) => {
      const controller = new AbortController();
      const origin = winner === "optional-hydration-budget"
        ? registerOwnedStoreDeadlineSignal(controller.signal, winner, Date.now(), 50)
        : callerStoreDeadlineOrigin(controller.signal, Date.now());
      let calls = 0;
      const f = fixture({ skill_forge_clusters: [cluster(1), cluster(2)] }, () => {
        if (++calls === 2) {
          if (winner !== "query-timeout") controller.abort();
          return winner === "query-timeout" ? "fixture request timed out" : "fixture request aborted";
        }
      });
      const read = f.ctx.runWithActiveReadDeadline({
        signal: controller.signal, hydrationStartedAtMs: Date.now(), abortOrigins: [origin]
      }, () => f.ctx.runWithActiveRefreshAbortSignal(controller.signal, () =>
        selectCorpusRowsKeyset(f.ctx, "skill_forge_clusters", "*", DB_SCOPE.workspaceId, DB_SCOPE.projectId, { pageSize: 1 })));
      await expect(read).rejects.toMatchObject({
        code: "store_deadline_exceeded", deadlineProvenance: { winner, phase: "query" }
      });
      expect(f.requests).toHaveLength(2);
    }
  );

  it("hydrates 401 vectors with two bounded workers and preserves batch order", async () => {
    const rows = Array.from({ length: 401 }, (_, n) => candidate(n + 1, { embedding: `[${n + 1}]` }));
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    const f = fixture({ skill_candidates: rows }, undefined, (request) => {
      if (request.table !== "skill_candidates") return 0;
      active++;
      peak = Math.max(peak, active);
      return new Promise<void>((resolve) => releases.push(() => { active--; resolve(); }));
    });

    const read = readSkillCorpusVectors(
      f.ctx, "skill_candidates", DB_SCOPE.workspaceId, DB_SCOPE.projectId,
      rows.map((row) => String(row.id))
    );
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(f.requests).toHaveLength(2);
    expect(peak).toBe(2);

    releases[1]!();
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    expect(active).toBe(2);
    releases[2]!();
    releases[0]!();

    expect((await read).map((row) => row.id)).toEqual(rows.map((row) => row.id));
    expect(f.requests.map((request) => request.rows)).toEqual([200, 200, 1]);
    expect(peak).toBe(2);
  });

  // Batch k of a vector read is the 200 ids starting at fixture id k * 200 + 1.
  function gatedVectorBatches(failing: Record<number, string>) {
    const rows = Array.from({ length: 801 }, (_, n) => candidate(n + 1, { embedding: `[${n + 1}]` }));
    const batchOf = (url: URL) => [0, 1, 2, 3, 4].find((batch) => (url.searchParams.get("id") ?? "").includes(id(batch * 200 + 1)))!;
    const releases: Array<() => void> = [];
    const f = fixture({ skill_candidates: rows }, (request, url) => {
      if (request.table === "skill_candidates") return failing[batchOf(url)];
    }, (request) => {
      if (request.table !== "skill_candidates") return 0;
      return new Promise<void>((resolve) => releases.push(resolve));
    });
    const read = readSkillCorpusVectors(
      f.ctx, "skill_candidates", DB_SCOPE.workspaceId, DB_SCOPE.projectId, rows.map((row) => String(row.id))
    );
    return { f, releases, read };
  }

  it("reports the earliest failed vector batch even when a later batch fails first", async () => {
    const { f, releases, read } = gatedVectorBatches({ 0: "first batch failure", 1: "second batch failure" });
    const outcome = read.then(() => "resolved", (error: Error) => error.message);
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    releases[1]!();
    await new Promise((resolve) => setTimeout(resolve, 25));
    releases[0]!();

    expect(await outcome).toBe("skill_candidates vector select failed: skill_candidates select failed: first batch failure");
    expect(f.requests).toHaveLength(2);
  });

  it("claims no further vector batch once one has failed", async () => {
    const { f, releases, read } = gatedVectorBatches({ 1: "second batch failure" });
    const outcome = read.then(() => "resolved", (error: Error) => error.message);
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    releases[1]!();
    await new Promise((resolve) => setTimeout(resolve, 25));
    releases[0]!();
    await new Promise((resolve) => setTimeout(resolve, 25));
    for (const release of releases.slice(2)) release();

    expect(await outcome).toBe("skill_candidates vector select failed: skill_candidates select failed: second batch failure");
    expect(f.requests).toHaveLength(2);
  });

  it("shares the existing optional facet budget across corpus pages", async () => {
    // Replace the suite's Date-only clock so request delays and the facet timer share time.
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(DB_NOW));
    let startFirstPage!: () => void;
    const firstPageStarted = new Promise<void>((resolve) => { startFirstPage = resolve; });
    const f = fixture({ skill_forge_clusters: Array.from({ length: 1001 }, (_, n) => cluster(n)) },
      undefined, (request) => {
        if (request.table !== "skill_forge_clusters") return 0;
        startFirstPage();
        return 30;
      });
    const read = f.store.refresh(DB_SCOPE, { sections: ["skills"], hydrationBudgetMs: 50 });
    const rejected = expect(read).rejects.toMatchObject({
      code: "store_hydration_failed", facet: "skills", table: "skill_forge_clusters",
      deadline: { winner: "optional-hydration-budget", configuredDeadlineMs: 50 }
    });
    await firstPageStarted;
    await vi.advanceTimersByTimeAsync(30);
    const pages = () => f.requests.filter((request) => request.table === "skill_forge_clusters");
    expect(pages().map((request) => request.rows)).toEqual([1000, 0]);
    await vi.advanceTimersByTimeAsync(20);
    await rejected;
    expect(pages()).toHaveLength(2);
    expect(f.store.snapshot().skillForgeClusters).toEqual([]);
  });

  it("honors an already-aborted refresh without applying any facet", async () => {
    const f = fixture({ skill_forge_clusters: [cluster(1)] });
    const controller = new AbortController(); controller.abort();
    await expect(f.store.refresh(DB_SCOPE, { sections: ["skills"], signal: controller.signal })).rejects.toThrow(/abort/i);
    expect(f.store.snapshot().skillForgeClusters).toEqual([]);
  });

  it("returns an empty corpus with exactly one physical read", async () => {
    const f = fixture({ skill_forge_clusters: [] });
    expect(await selectCorpusRowsKeyset(f.ctx, "skill_forge_clusters", "*", DB_SCOPE.workspaceId, undefined)).toEqual([]);
    expect(summarizeDbRequests(f.requests)).toMatchObject({ total: 1, rows: 0 });
  });

  it.each([0, -1, 1.5, NaN])("rejects invalid page size %s before reading", async (pageSize) => {
    const f = fixture({});
    await expect(selectCorpusRowsKeyset(f.ctx, "skill_candidates", "*", DB_SCOPE.workspaceId, undefined, { pageSize })).rejects.toThrow(/positive integer/);
    expect(f.requests).toHaveLength(0);
  });
});

describe("projections and persistence", () => {
  it("hydrates identical candidate fields and cluster evidence while transferring fewer cluster bytes", async () => {
    const tables = { skill_candidates: [candidate(1)], skill_forge_clusters: [cluster(2)] };
    const f = fixture(tables);
    const full = await f.ctx.selectRowsPaged("skill_forge_clusters", "*", (q) => q.eq("workspace_id", DB_SCOPE.workspaceId));
    const before = summarizeDbRequests(f.requests);
    f.reset();
    await f.ctx.selectRowsPaged("skill_candidates", "*", (q) => q.eq("workspace_id", DB_SCOPE.workspaceId));
    const candidateBefore = summarizeDbRequests(f.requests);
    f.reset();
    await f.store.refresh(DB_SCOPE, { sections: ["skills"] });
    const after = summarizeDbRequests(f.requests.filter((r) => r.table === "skill_forge_clusters"));
    const candidateAfter = summarizeDbRequests(f.requests.filter((r) => r.table === "skill_candidates"));
    expect(candidateAfter.rows).toBe(candidateBefore.rows);
    expect(candidateAfter.total).toBe(candidateBefore.total);
    expect(candidateAfter.bytes).toBeLessThan(candidateBefore.bytes);
    expect(after.rows).toBe(before.rows);
    expect(after.total).toBe(before.total);
    expect(after.bytes).toBeLessThan(before.bytes * 0.2);
    expect(f.store.snapshot().skills).toEqual(tables.skill_candidates.map(mapSkillRow));
    const hydrated = f.store.snapshot().skillForgeClusters[0]!;
    expect(hydrated).toMatchObject({ metadata: full[0]!.metadata, observationIds: [id(9)], actorIds: [id(8)], revision: 1 });
    expect(hydrated).not.toHaveProperty("centroidEmbedding");
    expect(f.requests.find((r) => r.table === "skill_candidates")?.select).toBe(SKILL_CANDIDATE_HYDRATION_COLUMNS);
    expect(f.requests.find((r) => r.table === "skill_forge_clusters")?.select).toBe(SKILL_FORGE_CLUSTER_HYDRATION_COLUMNS);
    console.log("CORPUS_BYTES", JSON.stringify({ before, after, candidateBefore, candidateAfter }));
    const vector = tables.skill_forge_clusters[0]!.centroid_embedding;
    await persistSkillForgeCluster(f.ctx, { ...hydrated, revision: 2 });
    expect(f.writes.at(-1)).not.toHaveProperty("centroid_embedding");
    expect(tables.skill_forge_clusters[0]!.centroid_embedding).toBe(vector);
    expect(JSON.stringify(tables.skill_forge_clusters[0]!.metadata)).toBe(JSON.stringify(full[0]!.metadata));
    await persistSkillForgeCluster(f.ctx, { ...hydrated, centroidEmbedding: undefined });
    expect(tables.skill_forge_clusters[0]!.centroid_embedding).toBeNull();
  });

  it("preserves omitted candidate vectors and metadata but persists an explicitly supplied vector", async () => {
    const durable = candidate(1);
    const f = fixture({ skill_candidates: [durable] });
    const vector = durable.embedding, metadata = durable.embedding_metadata;
    const rows = await selectCorpusRowsKeyset(f.ctx, "skill_candidates", SKILL_CANDIDATE_HYDRATION_COLUMNS.split(",").filter((v) => !["embedding", "embedding_metadata"].includes(v)).join(","), DB_SCOPE.workspaceId, DB_SCOPE.projectId);
    const mapped = mapSkillRow(rows[0]!);
    await persistSkill(f.ctx, { ...mapped, description: "changed" });
    expect(f.writes.at(-1)).not.toHaveProperty("embedding");
    expect(f.writes.at(-1)).not.toHaveProperty("embedding_metadata");
    expect(durable.embedding).toBe(vector);
    expect(durable.embedding_metadata).toEqual(metadata);
    expect(durable.evidence).toEqual({ evidence: "retain" });
    const replacement = Array(1536).fill(0.5);
    await persistSkill(f.ctx, { ...mapped, embedding: replacement });
    expect(JSON.parse(String(durable.embedding))).toEqual(replacement);
    await persistSkill(f.ctx, mapSkillRow({ ...durable, embedding: null, embedding_metadata: {} }));
    expect(durable.embedding).toBeNull();
    expect(durable.embedding_metadata).toEqual({});
  });

  it.each(["query-timeout", "caller-cancellation", "optional-hydration-budget"] as const)(
    "preserves vector batch deadline provenance: %s", async (winner) => {
      const controller = new AbortController();
      const origin = winner === "optional-hydration-budget"
        ? registerOwnedStoreDeadlineSignal(controller.signal, winner, Date.now(), 50)
        : callerStoreDeadlineOrigin(controller.signal, Date.now());
      let calls = 0;
      const rows = Array.from({ length: 201 }, (_, n) => candidate(n, { embedding: "[1]" }));
      const f = fixture({ skill_candidates: rows }, () => {
        if (++calls === 2) {
          if (winner !== "query-timeout") controller.abort();
          return winner === "query-timeout" ? "fixture request timed out" : "fixture request aborted";
        }
      });
      const read = f.ctx.runWithActiveReadDeadline({
        signal: controller.signal, hydrationStartedAtMs: Date.now(), abortOrigins: [origin]
      }, () => f.ctx.runWithActiveRefreshAbortSignal(controller.signal, () =>
        readSkillCorpusVectors(f.ctx, "skill_candidates", DB_SCOPE.workspaceId, DB_SCOPE.projectId, rows.map((row) => String(row.id)))));
      await expect(read).rejects.toMatchObject({
        code: "store_deadline_exceeded", deadlineProvenance: { winner, phase: "query" }
      });
      expect(f.requests).toHaveLength(2);
    }
  );

  it("rejects an on-demand vector failure rather than returning an empty vector set", async () => {
    const f = fixture({ skill_candidates: [candidate(1)] }, () => false);
    await expect(readSkillCorpusVectors(f.ctx, "skill_candidates", DB_SCOPE.workspaceId, DB_SCOPE.projectId, [id(1)]))
      .rejects.toThrow("skill_candidates vector select failed: skill_candidates select failed: fixture page failure");
    expect(f.requests).toHaveLength(1);
  });

  it("scopes on-demand vectors and never queries an empty id set", async () => {
    const f = fixture({ skill_forge_clusters: [cluster(1), cluster(2, { project_id: null }), cluster(3, { workspace_id: id(99) }), cluster(4, { project_id: id(98) })] });
    expect(await readSkillCorpusVectors(f.ctx, "skill_forge_clusters", DB_SCOPE.workspaceId, DB_SCOPE.projectId, [])).toEqual([]);
    expect(f.requests).toHaveLength(0);
    const rows = await readSkillCorpusVectors(f.ctx, "skill_forge_clusters", DB_SCOPE.workspaceId, DB_SCOPE.projectId, [1, 2, 3, 4].map(id));
    expect(rows.map((row) => row.id)).toEqual([id(1), id(2)]);
    expect(Object.keys(rows[0]!).sort()).toEqual(["centroid_embedding", "id"]);
  });
});

describe("opt-in scratchpad window", () => {
  it("pins the cursor timestamp as a leading bound on every continuation page", async () => {
    const rows = [
      note(1, { updated_at: "2026-09-28T00:00:00.000Z" }),
      note(2, { updated_at: "2026-09-28T00:00:00.000Z" }),
      note(3, { status: "resolved", updated_at: "2026-09-29T00:00:00.000Z" }),
      note(4, { status: "resolved", updated_at: "2025-01-01T00:00:00.000Z" })
    ];
    const f = fixture({ scratchpad_notes: rows });

    const hydrated = await selectBoundedScratchpadNoteRows(
      f.ctx, DB_SCOPE.workspaceId, DB_SCOPE.projectId, { recentSince: DB_NOW, pageSize: 2 }
    );

    expect(hydrated.map((row) => row.id)).toEqual([id(1), id(2), id(3)]);
    const pages = f.requests.filter((request) => request.table === "scratchpad_notes");
    expect(pages).toHaveLength(2);
    expect(pages[0]!.filters.some(([key]) => key === "updated_at")).toBe(false);
    expect(pages[1]!.filters).toContainEqual(["updated_at", `gte.${DB_NOW}`]);
    expect(pages[1]!.filters).toContainEqual([
      "or", `(updated_at.gt.${DB_NOW},and(updated_at.eq.${DB_NOW},id.gt.${id(2)}))`
    ]);
  });

  it("keeps every note that shares the cursor timestamp when the tie straddles a page", async () => {
    const old = "2025-01-01T00:00:00.000Z";
    const rows = [
      note(1), note(2), note(3, { status: "resolved" }), note(4, { status: "resolved" }),
      note(5, { updated_at: old }), note(6, { status: "resolved", updated_at: old }),
      note(7, { status: "resolved", updated_at: later })
    ];
    const f = fixture({ scratchpad_notes: rows });

    const hydrated = await selectBoundedScratchpadNoteRows(
      f.ctx, DB_SCOPE.workspaceId, DB_SCOPE.projectId, { recentSince: DB_NOW, pageSize: 2 }
    );

    // One unbounded request over the same retention filter is the reference: paging must return
    // exactly those rows, in that order, with the four DB_NOW ties split across three pages.
    expect(hydrated.map((row) => row.id)).toEqual([5, 1, 2, 3, 4, 7].map(id));
    const pages = f.requests.filter((request) => request.table === "scratchpad_notes");
    expect(pages.map((page) => page.rows)).toEqual([2, 2, 2, 0]);
    expect(pages.slice(1).map((page) => page.filters.find(([key]) => key === "updated_at")?.[1]))
      .toEqual([`gte.${DB_NOW}`, `gte.${DB_NOW}`, `gte.${later}`]);
  });

  it.each([DB_SCOPE.projectId, undefined])("preserves unresolved and recent notes, excludes foreign scope: %s", async (projectId) => {
    const old = "2025-01-01T00:00:00.000Z";
    const rows = [
      note(1, { status: "open", updated_at: old }), note(2, { status: "triaged", updated_at: old }),
      note(3, { status: "resolved" }), note(4, { status: "wontfix", updated_at: old }),
      note(5, { status: "open", project_id: null }), note(6, { status: "open", project_id: id(99) }),
      note(7, { status: "open", workspace_id: id(99) }), note(8, { status: "resolved", updated_at: old, project_id: null })
    ];
    const f = fixture({ scratchpad_notes: rows });
    const full = await selectScratchpadNoteRowsKeyset(f.ctx, DB_SCOPE.workspaceId, projectId, 2);
    const before = summarizeDbRequests(f.requests); f.reset();
    const bounded = await selectBoundedScratchpadNoteRows(f.ctx, DB_SCOPE.workspaceId, projectId, { recentSince: DB_NOW, pageSize: 2 });
    expect(bounded).toEqual(full.filter((row) => ["open", "triaged"].includes(String(row.status)) || String(row.updated_at) >= DB_NOW));
    expect(bounded.map((row) => row.id).sort()).toEqual((projectId ? [1, 2, 3, 5] : [5]).map(id));
    expect(summarizeDbRequests(f.requests).rows).toBeLessThan(before.rows);
    const after = summarizeDbRequests(f.requests);
    expect(after.bytes).toBeLessThan(before.bytes);
    console.log("SCRATCHPAD_BOUNDS", JSON.stringify({ scope: projectId ? "project" : "global", before, after }));
  });

  it("rejects invalid window timestamps", async () => {
    const f = fixture({});
    expect(() => selectBoundedScratchpadNoteRows(f.ctx, DB_SCOPE.workspaceId, undefined, { recentSince: "bad,or" })).toThrow(/valid timestamp/);
    expect(f.requests).toHaveLength(0);
  });
});
