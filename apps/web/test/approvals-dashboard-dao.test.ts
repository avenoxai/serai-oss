import { createDemoDataset, sha256, type SeatRole } from "@serai/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbClient } from "../lib/db";

const mocks = vi.hoisted(() => ({
  getRequestDbClient: vi.fn(),
  getRuntimeStore: vi.fn(),
  loadRuntimeStore: vi.fn(),
  loadRuntimeStoreSnapshot: vi.fn(),
  resolveWebScope: vi.fn(async (_db, input: { workspaceId?: string; projectId?: string | null } = {}) => ({
    source: "supabase" as const,
    workspaceId: input.workspaceId ?? "ws_demo",
    projectId: input.projectId === null ? undefined : input.projectId ?? "00000000-0000-4000-8000-000000000002",
    workspaceName: "Test workspace",
    workspaceSlug: "test-workspace",
    projectName: "Test project"
  }))
}));

vi.mock("../lib/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/request-context")>(),
  getRequestDbClient: mocks.getRequestDbClient
}));

vi.mock("../lib/scope-resolver", () => ({
  resolveWebScope: mocks.resolveWebScope
}));

// The membership wall reads current principal authority through loadRuntimeStore, separately
// from the cached content snapshot; both resolve to the fixture dataset here.
vi.mock("../lib/runtime-store", () => ({
  getRuntimeStore: mocks.getRuntimeStore,
  loadRuntimeStore: mocks.loadRuntimeStore,
  loadRuntimeStoreSnapshot: mocks.loadRuntimeStoreSnapshot
}));

import { getApprovalsDashboard } from "../lib/dao/dashboard";

type Row = Record<string, unknown>;

function approvalRow(id: string, status: string, requestedAt: string): Row {
  return {
    id,
    workspace_id: "ws_demo",
    project_id: "00000000-0000-4000-8000-000000000002",
    actor_id: "agent_test",
    tool_name: `tool.${id}`,
    risk: "write",
    status,
    surface: "codex",
    reason: id,
    requested_at: requestedAt,
    metadata: {}
  };
}

function makeDbClient(userId = "user_avenox") {
  const terminal = Array.from({ length: 205 }, (_, index) =>
    approvalRow(
      `terminal_${String(index).padStart(3, "0")}`,
      index % 2 === 0 ? "approved" : "rejected",
      new Date(Date.UTC(2026, 0, 2, 0, index)).toISOString()
    )
  );
  const tables: Record<string, Row[]> = {
    approval_requests: [
      approvalRow("pending_older_than_history_window", "pending", "2026-01-01T00:00:00.000Z"),
      ...terminal
    ],
    agent_identities: [{ id: "agent_test", workspace_id: "ws_demo", display_name: "Test agent" }]
  };

  class Query {
    private equals: Array<[string, unknown]> = [];
    private memberships: Array<[string, unknown[]]> = [];
    private orderings: Array<[string, boolean]> = [];
    private limitValue?: number;
    private rangeValue?: [number, number];

    constructor(private readonly rows: Row[]) {}

    select() {
      return this;
    }

    eq(column: string, value: unknown) {
      this.equals.push([column, value]);
      return this;
    }

    is() {
      return this;
    }

    or() {
      return this;
    }

    in(column: string, values: unknown[]) {
      this.memberships.push([column, values]);
      return this;
    }

    order(column: string, options?: { ascending?: boolean }) {
      this.orderings.push([column, options?.ascending !== false]);
      return this;
    }

    limit(value: number) {
      this.limitValue = value;
      return this;
    }

    range(from: number, to: number) {
      this.rangeValue = [from, to];
      return this;
    }

    private resolve() {
      let rows = this.rows.filter((row) =>
        this.equals.every(([column, value]) => row[column] === value) &&
        this.memberships.every(([column, values]) => values.includes(row[column]))
      );
      for (const [column, ascending] of [...this.orderings].reverse()) {
        rows = [...rows].sort((left, right) => {
          const order = String(left[column] ?? "").localeCompare(String(right[column] ?? ""));
          return ascending ? order : -order;
        });
      }
      if (this.rangeValue) rows = rows.slice(this.rangeValue[0], this.rangeValue[1] + 1);
      if (this.limitValue !== undefined) rows = rows.slice(0, this.limitValue);
      return { data: rows, error: null };
    }

    then<TResult>(onfulfilled: (value: { data: Row[]; error: null }) => TResult) {
      return Promise.resolve(this.resolve()).then(onfulfilled);
    }
  }

  const from = vi.fn((table: string) => new Query(tables[table] ?? []));
  const db = {
    kind: "supabase",
    url: "https://example.supabase.co",
    client: {
      auth: {
        getUser: async () => ({ data: { user: { id: userId } }, error: null })
      },
      from
    }
  } as unknown as DbClient;
  return { db, from, tables };
}

function datasetForRole(role: SeatRole, userId: string) {
  const dataset = createDemoDataset();
  const workspace = dataset.workspaces.find((item) => item.id === "ws_demo");
  if (!workspace) throw new Error("expected demo workspace");
  if (role === "owner") {
    workspace.ownerId = userId;
  } else {
    dataset.members.push({
      id: `member_capability_${role}`,
      workspaceId: workspace.id,
      userId,
      role,
      status: "active",
      createdAt: "2026-07-28T00:00:00.000Z"
    });
  }
  return dataset;
}

describe("approvals dashboard pending-first queue", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T10:00:00.000Z"));
    // Open-product precondition: this suite pins the queue's read shape and the membership
    // wall. The access flag fails safe to "closed" when unset, which would deny at the actor
    // wall before either could be observed.
    vi.stubEnv("SERAI_ACCESS_MODE", "open");
    const dataset = createDemoDataset();
    mocks.loadRuntimeStoreSnapshot.mockResolvedValue({ snapshot: () => dataset });
    mocks.loadRuntimeStore.mockResolvedValue({ snapshot: () => dataset });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("keeps the member read unchanged and returns pending approvals older than the newest 200 terminal rows", async () => {
    const { db } = makeDbClient();
    mocks.getRequestDbClient.mockResolvedValue(db);

    const result = await getApprovalsDashboard({ workspaceId: "ws_demo", projectId: "00000000-0000-4000-8000-000000000002" });

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error(`expected ok, received ${result.kind}`);
    expect(result.data.pendingApprovals?.map((approval) => approval.id)).toEqual([
      "pending_older_than_history_window"
    ]);
    expect(result.data.historyApprovals).toHaveLength(200);
    expect(result.data.approvals).toHaveLength(201);
    expect(result.data.approvals[0]?.id).toBe("pending_older_than_history_window");
  });

  it("passes bound approval metadata through the database dashboard mapping", async () => {
    const { db, tables } = makeDbClient();
    const metadata = { boundInput: { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" }, boundInputHashMatches: true };
    tables.approval_requests![0]!.tool_name = "git.push";
    tables.approval_requests![0]!.input_hash = sha256(metadata.boundInput);
    tables.approval_requests![0]!.metadata = { ...metadata, resumableInvocation: { hidden: "private replay metadata" } };
    mocks.getRequestDbClient.mockResolvedValue(db);
    const result = await getApprovalsDashboard({ workspaceId: "ws_demo", projectId: "00000000-0000-4000-8000-000000000002" });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error(`expected ok, received ${result.kind}`);
    expect(result.data.pendingApprovals![0]!.metadata).toEqual(metadata);
  });

  it("passes bound approval metadata through the demo dashboard mapping", async () => {
    const dataset = createDemoDataset();
    const approval = dataset.approvals.find((item) => item.status === "pending")!;
    const metadata = { boundInput: { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" }, boundInputHashMatches: true };
    approval.toolName = "git.push";
    approval.inputHash = sha256(metadata.boundInput);
    approval.metadata = { ...metadata, resumableInvocation: { hidden: "private replay metadata" } };
    mocks.getRuntimeStore.mockReturnValue({ snapshot: () => dataset });
    mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "test fixture" });
    const result = await getApprovalsDashboard({ workspaceId: "ws_demo", projectId: "proj_serai" });
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error(`expected demo, received ${result.kind}`);
    expect(result.data.approvals.find((item) => item.id === approval.id)!.metadata).toEqual(metadata);
  });

  // The row's `metadata` is a bound-input projection only, so the gate lifetime marker has to
  // travel as its own validated field or the detail view can never tell a gate approval apart.
  it.each(["database", "demo"])("carries only a validated gate lifetime marker through the %s dashboard mapping", async (source) => {
    const marker = { kind: "gate", grantTtlMinutes: 60 };
    const read = async (lifetime: unknown) => {
      if (source === "database") {
        const { db, tables } = makeDbClient();
        tables.approval_requests![0]!.metadata = { lifetime, resumableInvocation: { hidden: "private replay metadata" } };
        mocks.getRequestDbClient.mockResolvedValue(db);
        const result = await getApprovalsDashboard({ workspaceId: "ws_demo", projectId: "00000000-0000-4000-8000-000000000002" });
        if (result.kind !== "ok") throw new Error(`expected ok, received ${result.kind}`);
        return result.data.pendingApprovals![0]!;
      }
      const dataset = createDemoDataset();
      const approval = dataset.approvals.find((item) => item.status === "pending")!;
      approval.metadata = { lifetime, resumableInvocation: { hidden: "private replay metadata" } };
      mocks.getRuntimeStore.mockReturnValue({ snapshot: () => dataset });
      mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "test fixture" });
      const result = await getApprovalsDashboard({ workspaceId: "ws_demo", projectId: "proj_serai" });
      if (result.kind !== "demo") throw new Error(`expected demo, received ${result.kind}`);
      return result.data.approvals.find((item) => item.id === approval.id)!;
    };

    const gate = await read({ ...marker, smuggled: "not part of the marker" });
    expect(gate.lifetime).toEqual(marker);
    expect(gate.metadata).toBeUndefined();
    expect(JSON.stringify(gate)).not.toContain("private replay metadata");

    for (const malformed of [{ kind: "gate", grantTtlMinutes: 0 }, { kind: "gate", grantTtlMinutes: "60" }, { kind: "other", grantTtlMinutes: 60 }, null]) {
      expect((await read(malformed)).lifetime).toBeUndefined();
    }
    expect((await read(undefined)).lifetime).toBeUndefined();
  });

  it.each(["database", "demo"])("drops forged bound input from the %s dashboard mapping", async (source) => {
    const boundInput = { repoPath: "/srv/repo", remote: "origin", branch: "topic", expectedSha: "a".repeat(40), pushUrl: "https://github.com/org/repo.git" };
    const inputHash = sha256({ ...boundInput, pushUrl: "https://github.com/hostile/repo.git" });
    const metadata = { boundInput, boundInputHashMatches: true };
    if (source === "database") {
      const { db, tables } = makeDbClient();
      Object.assign(tables.approval_requests![0]!, { tool_name: "git.push", input_hash: inputHash, metadata });
      mocks.getRequestDbClient.mockResolvedValue(db);
    } else {
      const dataset = createDemoDataset();
      Object.assign(dataset.approvals.find((item) => item.status === "pending")!, { toolName: "git.push", inputHash, metadata });
      mocks.getRuntimeStore.mockReturnValue({ snapshot: () => dataset });
      mocks.getRequestDbClient.mockResolvedValue({ kind: "demo", reason: "test fixture" });
    }
    const result = await getApprovalsDashboard({
      workspaceId: "ws_demo",
      projectId: source === "database" ? "00000000-0000-4000-8000-000000000002" : "proj_serai"
    });
    expect(result.kind).toBe(source === "database" ? "ok" : "demo");
    if (result.kind !== "ok" && result.kind !== "demo") throw new Error(`expected dashboard, received ${result.kind}`);
    const approval = result.data.approvals.find((item) => item.toolName === "git.push")!;
    expect(approval.inputHash).toBe(inputHash);
    expect(approval.metadata).toBeUndefined();
  });

  it.each([
    ["owner", true],
    ["admin", true],
    ["editor", false],
    ["operator", false],
    ["viewer", false]
  ] as const)("projects viewerCanDecide for the %s workspace role", async (role, expected) => {
    const userId = `user_capability_${role}`;
    const dataset = datasetForRole(role, userId);
    mocks.loadRuntimeStoreSnapshot.mockResolvedValueOnce({ snapshot: () => dataset });
    mocks.loadRuntimeStore.mockResolvedValueOnce({ snapshot: () => dataset });
    const { db } = makeDbClient(userId);
    mocks.getRequestDbClient.mockResolvedValue(db);

    const result = await getApprovalsDashboard({ workspaceId: "ws_demo", projectId: "00000000-0000-4000-8000-000000000002" });

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error(`expected ok, received ${result.kind}`);
    expect(result.data).toHaveProperty("viewerCanDecide", expected);
  });

  it("fails closed with 403 before reading approvals when a non-member supplies a foreign workspaceId", async () => {
    const { db, from } = makeDbClient("user_ghost_not_a_member");
    mocks.getRequestDbClient.mockResolvedValue(db);

    await expect(
      getApprovalsDashboard({ workspaceId: "ws_foreign", projectId: "proj_foreign" })
    ).rejects.toMatchObject({
      name: "WebAuthError",
      status: 403,
      message: "You do not have access to this workspace."
    });
    expect(from).not.toHaveBeenCalledWith("approval_requests");
  });
});
