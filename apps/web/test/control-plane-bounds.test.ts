import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbModule from "../lib/db";
import type { DbClient } from "../lib/db";
import { getApprovalsDashboard } from "../lib/dao/dashboard";
import { listSkillDashboard } from "../lib/dao/skills";

// Finding #14: control-plane list/payload reads must be bounded and must not drag
// heavy never-rendered columns over the wire. These tests record the SELECT
// column lists and LIMIT calls each DAO issues against a fake Supabase client,
// then assert the bounds — exercising the real scope-resolution + DAO paths.

type Row = Record<string, unknown>;
type Capture = { selects: string[]; limits: number[]; nullFilters: string[] };

function makeRecorder() {
  const captures = new Map<string, Capture>();
  const capture = (table: string): Capture => {
    let entry = captures.get(table);
    if (!entry) {
      entry = { selects: [], limits: [], nullFilters: [] };
      captures.set(table, entry);
    }
    return entry;
  };

  const tables: Record<string, Row[]> = {
    workspaces: [
      { id: "ws_demo", owner_id: "user_avenox", slug: "northwind", name: "Northwind", created_at: "2026-05-01T00:00:00.000Z" }
    ],
    projects: [
      {
        id: "00000000-0000-4000-8000-000000000002",
        workspace_id: "ws_demo",
        owner_id: "user_avenox",
        slug: "serai",
        name: "Serai",
        created_at: "2026-05-02T00:00:00.000Z"
      }
    ],
    workspace_members: [
      { workspace_id: "ws_demo", user_id: "user_avenox", status: "active", created_at: "2026-05-01T00:00:00.000Z" }
    ],
    agent_identities: [{ id: "agent_codex", display_name: "Codex", surface: "codex", workspace_id: "ws_demo" }],
    approval_requests: [
      {
        id: "appr_1",
        workspace_id: "ws_demo",
        project_id: "00000000-0000-4000-8000-000000000002",
        actor_id: "agent_codex",
        tool_name: "github.push_branch",
        risk: "write",
        status: "pending",
        reason: "ship",
        requested_at: "2026-06-05T10:00:00.000Z"
      },
      {
        id: "ticket_1",
        workspace_id: "ws_demo",
        project_id: "00000000-0000-4000-8000-000000000002",
        actor_id: "agent_codex",
        tool_name: "github.push_branch",
        risk: "write",
        status: "pending",
        reason: "host transport",
        requested_at: "2026-06-05T10:01:00.000Z",
        metadata: { hostExecutionTicket: { version: 1 } }
      }
    ],
    skill_candidates: [
      {
        id: "00000000-0000-4000-8000-000000000301",
        workspace_id: "ws_demo",
        project_id: "00000000-0000-4000-8000-000000000002",
        scope: "project",
        name: "demo skill",
        description: "x",
        trigger_reason: "y",
        status: "candidate",
        origin: "background-review",
        source_receipt_ids: [],
        evidence: {},
        created_at: "2026-06-01T00:00:00.000Z",
        updated_at: "2026-06-01T00:00:00.000Z"
      }
    ],
    skill_usage_records: [],
    skill_forge_reviews: [],
    skill_forge_clusters: [],
    skill_forge_feedback: [],
    skill_support_files: []
  };

  class Query {
    private filters: Array<[string, unknown]> = [];
    private limitN?: number;
    constructor(
      private readonly table: string,
      private readonly rows: Row[]
    ) {}
    select(cols?: string) {
      if (typeof cols === "string") capture(this.table).selects.push(cols);
      return this;
    }
    eq(column: string, value: unknown) {
      this.filters.push([column, value]);
      return this;
    }
    is(column: string, value: unknown) {
      capture(this.table).nullFilters.push(column);
      this.filters.push([column, value]);
      return this;
    }
    neq() {
      return this;
    }
    or() {
      return this;
    }
    in() {
      return this;
    }
    order() {
      return this;
    }
    limit(n: number) {
      capture(this.table).limits.push(n);
      this.limitN = n;
      return this;
    }
    private resolve() {
      let rows = this.rows.filter((row) => this.filters.every(([column, value]) => {
        if (column === "metadata->hostExecutionTicket") {
          const metadata = row.metadata;
          const ticket = metadata && typeof metadata === "object" && !Array.isArray(metadata)
            ? (metadata as Record<string, unknown>).hostExecutionTicket
            : undefined;
          return value === null ? ticket === undefined || ticket === null : ticket === value;
        }
        return row[column] === value;
      }));
      if (this.limitN != null) rows = rows.slice(0, this.limitN);
      return { data: rows, error: null, count: rows.length };
    }
    async maybeSingle() {
      return { data: this.resolve().data[0] ?? null, error: null };
    }
    then<TResult>(
      onfulfilled: (value: { data: Row[]; error: null; count: number }) => TResult,
      onrejected?: (reason: unknown) => TResult
    ) {
      return Promise.resolve(this.resolve()).then(onfulfilled, onrejected);
    }
  }

  const dbClient = {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: { getUser: async () => ({ data: { user: { id: "user_avenox" } }, error: null }) },
      from: (table: string) => new Query(table, tables[table] ?? [])
    }
  } as unknown as DbClient;

  return { captures, dbClient };
}

describe("control-plane bounded reads (finding #14)", () => {
  let captures: Map<string, Capture>;

  beforeEach(() => {
    // Open-product precondition: these assertions are about bounded reads, and the access flag
    // fails safe to "closed" when unset — which would 403 at the actor wall before any query
    // was ever issued.
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    const recorder = makeRecorder();
    captures = recorder.captures;
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(recorder.dbClient);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("getApprovalsDashboard projects explicit columns (never select *) and bounds the window", async () => {
    const result = await getApprovalsDashboard();
    expect(result.kind).toBe("ok");

    const approval = captures.get("approval_requests");
    expect(approval).toBeDefined();
    expect(approval!.selects.length).toBeGreaterThan(0);
    for (const select of approval!.selects) {
      expect(select).not.toContain("*");
    }
    expect(approval!.limits.length).toBeGreaterThan(0);
    expect(Math.max(...approval!.limits)).toBeLessThanOrEqual(1000);
    expect(approval!.nullFilters).toContain("metadata->hostExecutionTicket");
  });

  it("getApprovalsDashboard still maps rows correctly under the bounded read", async () => {
    const result = await getApprovalsDashboard();
    if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
    expect(result.data.approvals).toHaveLength(1);
    expect(result.data.approvals[0]).toMatchObject({
      toolName: "github.push_branch",
      status: "pending",
      agentDisplayName: "Codex"
    });
  });

  it("listSkillDashboard drops heavy never-rendered columns from every list payload", async () => {
    const result = await listSkillDashboard();
    expect(result.kind).toBe("ok");

    const candidateSelects = (captures.get("skill_candidates")?.selects ?? []).join("|");
    expect(candidateSelects).not.toContain("embedding");
    expect(candidateSelects).not.toContain("draft_content");
    expect(candidateSelects).not.toContain("draft_manifest");
    // evidence IS rendered (action/confidence/signals/targetSkill) — keep it.
    expect(candidateSelects).toContain("evidence");

    const clusterSelects = (captures.get("skill_forge_clusters")?.selects ?? []).join("|");
    expect(clusterSelects).not.toContain("centroid_embedding");
  });

  it("listSkillDashboard bounds every append-only list read", async () => {
    await listSkillDashboard();
    for (const table of [
      "skill_candidates",
      "skill_usage_records",
      "skill_forge_reviews",
      "skill_forge_clusters",
      "skill_forge_feedback"
    ]) {
      const limits = captures.get(table)?.limits ?? [];
      expect(limits.length, `${table} list read must be bounded`).toBeGreaterThan(0);
    }
  });
});
