import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emptyOverview,
  getContextDashboard,
  getControlPlaneOverview,
  type ControlPlaneOverview
} from "../lib/dao/control-plane-overview";
import { resetDbClientForTesting } from "../lib/db";
import * as dbModule from "../lib/db";
import type { DbClient } from "../lib/db";

// Schema-drift guard for the live Supabase path. Demo-mode tests (below) cannot catch a
// wrong column name because the in-memory store ignores the PostgREST select list — so a
// bad column 500s only against real Postgres ("column checkpoints.content_hash does not
// exist"). This source assertion pins the real column names this DAO must query.
describe("control-plane-overview live query columns (schema-drift guard)", () => {
  const daoSource = readFileSync(new URL("../lib/dao/control-plane-overview.ts", import.meta.url), "utf8");
  const readerSource = readFileSync(new URL("../lib/dao/control-plane-overview-reads.ts", import.meta.url), "utf8");

  it("selects checkpoints.checkpoint_hash — the real column — never a phantom content_hash", () => {
    // checkpoints carries checkpoint_hash (+ previous_checkpoint_hash); content_hash lives on
    // resource_versions/documents, not checkpoints. Querying content_hash here broke the
    // Agent Control Plane page against live Supabase.
    expect(daoSource).toContain('"id, name, status, checkpoint_hash, created_at"');
    expect(daoSource).not.toContain("content_hash");
  });

  it("threads the selected project scope into live overview tables that carry project_id", () => {
    // A project-scoped overview must not aggregate sibling-project approvals, receipts,
    // Skill Forge rows, versions, checkpoints, or integrations from the same workspace.
    expect(daoSource).toContain("function applyProjectScope");
    expect(daoSource).toContain("fetchQueuePanels(db.client, scope.workspaceId, scope.projectId, actorIndex)");
    expect(readerSource).toContain("fetchApprovalQueue(client, workspaceId, projectId, actorsById)");
    expect(readerSource).toContain("fetchReceipts(client, workspaceId, projectId, actorsById)");
    expect(readerSource).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "all" })');
    expect(daoSource).toContain("fetchSkillForge(db.client, scope.workspaceId, scope.projectId, actorIndex)");
    expect(daoSource).toContain("fetchVersionControl(db.client, scope.workspaceId, scope.projectId)");
    expect(daoSource).toContain("fetchIntegrationRouter(db.client, scope.workspaceId, scope.projectId)");
  });

  it("preserves raw receipt statuses in the overview ledger", () => {
    const start = readerSource.indexOf("async function fetchReceipts");
    const end = readerSource.indexOf("export function fetchQueuePanels", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const receipts = readerSource.slice(start, end);

    expect(receipts).toContain("coerceReceiptStatus(row.status)");
    expect(receipts).not.toContain('row.status === "executed" ? "committed" : "pending"');
  });
});

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>) {
  for (const key of ENV_KEYS) {
    if (snapshot[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = snapshot[key];
    }
  }
}

function expectAllRequiredTilesPresent(overview: ControlPlaneOverview) {
  const tileIds = overview.contextBundle.tiles.map((tile) => tile.id);
  expect(tileIds).toEqual(["memory", "docs", "skills", "soul", "tools"]);
}

describe("apps/web control-plane-overview DAO", () => {
  let originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    originalEnv = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
  });

  afterEach(() => {
    restoreEnv(originalEnv);
    resetDbClientForTesting();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe("demo fallback path", () => {
    it("returns a demo overview when Supabase env is missing", async () => {
      const result = await getControlPlaneOverview();
      expect(result.kind).toBe("demo");
      if (result.kind !== "demo") throw new Error("expected demo result");
      expect(result.reason).toBe("no-supabase-env");
      expect(result.data.source).toBe("demo");
    });

    it("returns a demo overview when SERAI_FORCE_DEMO is set", async () => {
      process.env.SERAI_FORCE_DEMO = "1";
      const result = await getControlPlaneOverview();
      expect(result.kind).toBe("demo");
      if (result.kind !== "demo") throw new Error("expected demo result");
      expect(result.reason).toBe("explicit-demo");
    });

    it("returns empty rows and zeroed counts in the demo fallback", async () => {
      const result = await getControlPlaneOverview();
      expect(result.kind).toBe("demo");
      if (result.kind !== "demo") throw new Error("expected demo result");
      expect(result.data.agentSessions.rows).toEqual([]);
      expect(result.data.agentSessions.total).toBe(0);
      expect(result.data.approvalQueue.pendingCount).toBe(0);
      expect(result.data.receiptLedger.total).toBe(0);
      expect(result.data.versionControl.checkpoints).toEqual([]);
      expect(result.data.integrationRouter.rows).toEqual([]);
      expectAllRequiredTilesPresent(result.data);
    });

    it("declares the canonical context bundle tile ids in order", async () => {
      const result = await getControlPlaneOverview();
      if (result.kind !== "demo") throw new Error("expected demo result");
      expectAllRequiredTilesPresent(result.data);
      const memoryTile = result.data.contextBundle.tiles.find((tile) => tile.id === "memory");
      expect(memoryTile?.value).toBe("0");
    });

    it("serves the context page from the narrow context dashboard helper", async () => {
      const result = await getContextDashboard();
      expect(result.kind).toBe("demo");
      if (result.kind !== "demo") throw new Error("expected demo result");
      expect(result.data.contextBundle.tiles.map((tile) => tile.id)).toEqual([
        "memory",
        "docs",
        "skills",
        "soul",
        "tools"
      ]);
      expect("approvalQueue" in result.data).toBe(false);
      expect("receiptLedger" in result.data).toBe(false);
    });

    it("declares the Skill Forge stats with stable labels", async () => {
      const result = await getControlPlaneOverview();
      if (result.kind !== "demo") throw new Error("expected demo result");
      const labels = result.data.skillForge.stats.map((stat) => stat.label);
      expect(labels).toContain("Review Mode");
      expect(labels.length).toBeGreaterThanOrEqual(4);
    });

    it("declares three version-control stats including Tracked Kinds and Checkpoints", async () => {
      const result = await getControlPlaneOverview();
      if (result.kind !== "demo") throw new Error("expected demo result");
      const labels = result.data.versionControl.stats.map((stat) => stat.label);
      expect(labels.length).toBe(3);
      expect(labels).toContain("Tracked Kinds");
      expect(labels).toContain("Checkpoints");
    });
  });

  describe("emptyOverview helper", () => {
    it("returns a deterministically-shaped overview for explicit empty states", () => {
      const overview = emptyOverview();
      expect(overview.source).toBe("supabase");
      expect(overview.workspaceId).toBe("");
      expect(overview.agentSessions.rows).toEqual([]);
      expect(overview.approvalQueue.rows).toEqual([]);
      expect(overview.receiptLedger.rows).toEqual([]);
      expectAllRequiredTilesPresent(overview);
    });

    it("returns a soul tile labelled None when no profile exists", () => {
      const overview = emptyOverview();
      const soulTile = overview.contextBundle.tiles.find((tile) => tile.id === "soul");
      expect(soulTile?.value).toBe("None");
    });

    it("uses the provided workspace id when called with one", () => {
      const overview = emptyOverview("ws_test");
      expect(overview.workspaceId).toBe("ws_test");
    });

    it("does not mark an empty integration summary healthy by default", () => {
      const overview = emptyOverview();
      expect(overview.integrationRouter.allHealthy).toBe(false);
      expect(overview.integrationRouter.lastCheckedMinAgo).toBe(0);
    });
  });

  it("previews only pending approval requests and keeps the count aligned", async () => {
    type Row = Record<string, unknown>;
    const tables: Record<string, Row[]> = {
      workspaces: [{ id: "ws_demo", owner_id: "user_demo", slug: "demo", name: "Demo" }],
      workspace_members: [{ workspace_id: "ws_demo", user_id: "user_demo", status: "active" }],
      agent_identities: [{ id: "agent_demo", workspace_id: "ws_demo", display_name: "Demo Agent", surface: "cli" }],
      approval_requests: [
        {
          id: "approved_newer",
          workspace_id: "ws_demo",
          actor_id: "agent_demo",
          tool_name: "github.push_branch",
          risk: "write",
          status: "approved",
          requested_at: "2026-10-05T12:01:00.000Z"
        },
        {
          id: "pending_older",
          workspace_id: "ws_demo",
          actor_id: "agent_demo",
          tool_name: "github.push_branch",
          risk: "write",
          status: "pending",
          requested_at: "2026-10-05T12:00:00.000Z"
        }
      ]
    };

    class Query {
      private filters: Array<[string, unknown]> = [];
      private limitCount?: number;
      private descendingColumn?: string;

      constructor(private readonly rows: Row[]) {}
      select() { return this; }
      eq(column: string, value: unknown) { this.filters.push([column, value]); return this; }
      neq(column: string, value: unknown) {
        this.filters.push([column, { excludes: (candidate: unknown) => candidate !== value }]);
        return this;
      }
      in(column: string, values: unknown[]) {
        this.filters.push([column, { includes: (value: unknown) => values.includes(value) }]);
        return this;
      }
      is(column: string, value: unknown) { this.filters.push([column, value]); return this; }
      or() { return this; }
      order(column: string, options?: { ascending?: boolean }) {
        if (options?.ascending === false) this.descendingColumn = column;
        return this;
      }
      limit(count: number) { this.limitCount = count; return this; }
      private result() {
        let data = this.rows.filter((row) => this.filters.every(([key, value]) =>
          typeof value === "object" && value !== null
            ? "includes" in value
              ? (value as { includes(candidate: unknown): boolean }).includes(row[key])
              : (value as { excludes(candidate: unknown): boolean }).excludes(row[key])
            : row[key] === value
        ));
        if (this.descendingColumn) {
          const key = this.descendingColumn;
          data = [...data].sort((left, right) => String(right[key]).localeCompare(String(left[key])));
        }
        if (this.limitCount !== undefined) data = data.slice(0, this.limitCount);
        return { data, count: data.length, error: null };
      }
      async maybeSingle() { return { data: this.result().data[0] ?? null, error: null }; }
      then<TResult>(onfulfilled: (value: { data: Row[]; count: number; error: null }) => TResult) {
        return Promise.resolve(this.result()).then(onfulfilled);
      }
    }

    const dbClient = {
      kind: "supabase",
      url: "https://example.supabase.co",
      client: {
        auth: { getUser: async () => ({ data: { user: { id: "user_demo" } }, error: null }) },
        from: (table: string) => new Query(tables[table] ?? []),
        rpc: async () => ({ data: [], error: null })
      }
    } as unknown as DbClient;
    vi.spyOn(dbModule, "getDbClient").mockResolvedValue(dbClient);
    vi.stubEnv("SERAI_ACCESS_MODE", "open");

    const result = await getControlPlaneOverview();
    if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`);

    expect(result.data.approvalQueue.pendingCount).toBe(1);
    expect(result.data.approvalQueue.rows.map((row) => row.id)).toEqual(["pending_older"]);
  });
});
