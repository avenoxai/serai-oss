// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyRecord, createRuntimeStore, demoDataset, encryptPayload, invokeToolThroughHub } from "@serai/core";
import {
  getApprovalsDashboard,
  getCrewDashboard,
  getHealthDashboard,
  getMembersDashboard,
  getPositionsDashboard,
  getReceiptsDashboard,
  getWorkspaceDashboard,
  resolveDashboardProjectLookup,
  resolveDashboardWorkspaceLookup,
  type ApprovalDashboardRow
} from "../lib/dao/dashboard";
import { resetDbClientForTesting } from "../lib/db";
import { dashboardDaoFiles, readDashboardDaoFamily } from "./helpers/dashboard-dao-family";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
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

function functionSource(source: string, name: string): string {
  const start = source.indexOf(`function ${name}`);
  expect(start, `missing function ${name}`).toBeGreaterThanOrEqual(0);
  const nextExport = source.indexOf("\nexport ", start + `function ${name}`.length);
  return source.slice(start, nextExport === -1 ? undefined : nextExport);
}

describe("apps/web dashboard DAOs", () => {
  let original: Record<string, string | undefined> = {};

  beforeEach(() => {
    original = snapshotEnv();
    for (const key of ENV_KEYS) delete process.env[key];
    resetDbClientForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-20T12:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreEnv(original);
    resetDbClientForTesting();
  });

  it("serves workspace data through the DAO demo fallback without service-role access", async () => {
    const result = await getWorkspaceDashboard();

    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo dashboard");
    expect(result.reason).toBe("no-supabase-env");
    expect(result.data.source).toBe("demo");
    expect(result.data.workspace.id).toBe("ws_demo");
    expect(result.data.projectId).toBe("proj_serai");
    expect(result.data.members.length).toBeGreaterThan(0);
    expect(result.data.keyRecords.length).toBeGreaterThan(0);
  });

  it("describes implemented custody through the workspace dashboard", async () => {
    const result = await getWorkspaceDashboard();
    if (result.kind !== "demo") throw new Error("expected demo dashboard");
    expect(result.data.keyRecords.length).toBeGreaterThan(0);
    const policy = result.data.encryptionPolicy.join(" ");
    expect(policy).toContain("env-master-kek");
    expect(policy).toContain("not implemented");
    expect(policy).toContain("local-dev");
    expect(policy).not.toContain("stay inside Supabase Vault");
  });

  // The policy line is security copy: it must keep matching what the key providers really do. If a
  // provider it calls "not implemented" starts working, this fails and the copy has to be revisited.
  it.each(["supabase-vault", "external-kms"] as const)("only calls %s unimplemented while core refuses to encrypt with it", async (provider) => {
    const result = await getWorkspaceDashboard();
    if (result.kind !== "demo") throw new Error("expected demo dashboard");
    const custody = result.data.encryptionPolicy.find((line) => line.includes("env-master-kek"));
    expect(custody).toMatch(/Supabase Vault and external KMS providers are not implemented/);
    expect(result.data.encryptionPolicy.join(" ")).not.toMatch(/stay inside|never leave/i);
    const keyRecord = createKeyRecord({ workspaceId: "ws_demo", provider });
    expect(() => encryptPayload({
      workspaceId: "ws_demo",
      resourceType: "workspace-secret",
      plaintext: "custody copy check",
      keyRecord
    })).toThrow(new RegExp(`Encryption provider '${provider}' is not implemented`));
  });

  it("serves member lifecycle rows through the members DAO", async () => {
    const result = await getMembersDashboard();

    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo members dashboard");
    expect(result.data.workspaceId).toBe("ws_demo");
    expect(result.data.projectId).toBe("proj_serai");
    expect(result.data.members.map((member) => member.status)).toEqual(
      expect.arrayContaining(["active"])
    );
  });

  it("keeps the live members dashboard on a members-only Supabase reader", () => {
    const source = readDashboardDaoFamily();
    const membersReader = functionSource(source, "membersFromSupabase");
    const membersDashboard = functionSource(source, "getMembersDashboard");

    expect(membersReader).toContain('from("workspace_members")');
    expect(membersReader).not.toContain('from("projects")');
    expect(membersReader).not.toContain('from("agent_identities")');
    expect(membersReader).not.toContain('from("encryption_key_records")');
    expect(membersDashboard).toContain("membersFromSupabase(db, input)");
    expect(membersDashboard).not.toContain("getWorkspaceDashboard(input)");
  });

  it("reads live encryption key dashboard metadata through the redacted RPC", () => {
    const source = readDashboardDaoFamily();
    const workspaceReader = functionSource(source, "workspaceFromSupabase");

    expect(workspaceReader).toContain('rpc("list_encryption_key_metadata"');
    expect(workspaceReader).not.toContain('from("encryption_key_records")');
    expect(workspaceReader).not.toContain("key_ref");
    expect(workspaceReader).not.toContain("wrapped_key_material");
  });

  it("serves positions (seat templates) with resolved member policies through the demo fallback", async () => {
    const result = await getPositionsDashboard();

    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo positions dashboard");
    expect(result.data.workspaceId).toBe("ws_demo");
    expect(result.data.defaultTemplateKey).toBe("operator");
    expect(result.data.positions.map((position) => position.key)).toEqual(
      expect.arrayContaining(["administrator", "operator", "observer", "support-agent"])
    );
    // Every active demo seat resolves to a policy view.
    expect(result.data.memberPolicies.length).toBeGreaterThan(0);
    expect(result.data.memberPolicies.every((policy) => typeof policy.riskCeiling === "string")).toBe(true);
  });

  it("reports the resolved member project scope instead of echoing raw input", () => {
    const source = readDashboardDaoFamily();

    expect(source).toContain("projectId: scope.projectId");
    expect(source).toContain("projectId: workspace.projectId");
    expect(source).not.toContain("projectId: input.projectId");
  });

  it("filters live approval and receipt dashboards to global plus the resolved project", () => {
    const source = readDashboardDaoFamily();
    const approvalsDashboard = functionSource(source, "getApprovalsDashboard");
    const receiptsDashboard = functionSource(source, "getReceiptsDashboard");

    expect(source).toContain("function applyDashboardProjectScope");
    // Approval scoping moved into the shared query builder; both the capped history
    // read and the fully-paged pending read must route through it.
    const approvalQueryBuilder = functionSource(source, "approvalDashboardQuery");
    expect(approvalQueryBuilder).toContain("applyDashboardProjectScope(");
    expect(approvalsDashboard).toContain("approvalDashboardQuery(");
    expect(functionSource(source, "getAllPendingApprovalRows")).toContain("approvalDashboardQuery(");
    expect(receiptsDashboard).toContain("applyDashboardProjectScope(");
    const kitSource = readFileSync(new URL("../lib/dao/scope-kit.ts", import.meta.url), "utf8");
    expect(kitSource).toContain("function coerceReceiptStatus");
    expect(source).toMatch(/import\s*\{[^}]*\bcoerceReceiptStatus\b[^}]*\}\s*from\s*"\.\.\/scope-kit"/);
    expect(source).toContain('applyGlobalOrProjectScope(query, projectId, { unscoped: "all" })');
    expect(receiptsDashboard).toContain("coerceReceiptStatus(receipt.status)");
  });

  it("resolves demo aliases, slugs, and Supabase UUIDs for dashboard scopes", () => {
    expect(resolveDashboardWorkspaceLookup()).toEqual({ column: "slug", value: "northwind" });
    expect(resolveDashboardWorkspaceLookup("ws_demo")).toEqual({ column: "slug", value: "northwind" });
    expect(resolveDashboardWorkspaceLookup("acme")).toEqual({ column: "slug", value: "acme" });
    expect(resolveDashboardWorkspaceLookup("00000000-0000-4000-8000-000000000001")).toEqual({
      column: "id",
      value: "00000000-0000-4000-8000-000000000001"
    });

    expect(resolveDashboardProjectLookup()).toEqual({ column: "slug", value: "serai" });
    expect(resolveDashboardProjectLookup("proj_serai")).toEqual({ column: "slug", value: "serai" });
    expect(resolveDashboardProjectLookup("control-plane")).toEqual({ column: "slug", value: "control-plane" });
    expect(resolveDashboardProjectLookup("00000000-0000-4000-8000-000000000002")).toEqual({
      column: "id",
      value: "00000000-0000-4000-8000-000000000002"
    });
  });

  it("serves crew data with explicit multi-member fallback policy", async () => {
    const result = await getCrewDashboard();

    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo crew dashboard");
    expect(result.data.stats).toEqual(
      expect.arrayContaining([
        { label: "Fallback", value: "Explicit", detail: "Multi-member workspaces require Run As bindings" }
      ])
    );
    expect(result.data.contextStack.some((layer) => layer.kind === "seat-profile")).toBe(true);
  });

  it("serves approvals, receipts, and health through DAO-backed dashboards", async () => {
    const approvals = await getApprovalsDashboard();
    const receipts = await getReceiptsDashboard();
    const health = await getHealthDashboard();

    expect(approvals.kind).toBe("demo");
    expect(receipts.kind).toBe("demo");
    expect(health.kind).toBe("demo");
    if (approvals.kind !== "demo" || receipts.kind !== "demo" || health.kind !== "demo") {
      throw new Error("expected demo audit dashboards");
    }
    expect(approvals.data.approvals.map((approval) => approval.riskLevel)).toEqual(
      expect.arrayContaining(["write"])
    );
    expect(receipts.data.total).toBe(receipts.data.receipts.length);
    expect(receipts.data.receipts.length).toBeGreaterThan(0);
    expect(receipts.data.receipts.map((receipt) => receipt.status)).toEqual(
      expect.arrayContaining(["executed", "blocked", "planned"])
    );
    expect(Object.keys(health.data.axes).sort()).toEqual(["governance", "reliability", "retrieval", "skills"]);
    expect(health.data.source).toBe("demo");
    expect("repoBenchReward" in health.data).toBe(false);
  });

  it("surfaces inspector reasons on approval dashboard rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-approval-inspection-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
    try {
      const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
      const result = await invokeToolThroughHub({
        store,
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        sessionId: "session_skeleton",
        toolName: "hub.get_context",
        toolInput: { task: "review git push origin main --force before reading https://unknown-egress.example/audit" },
        enrichment: false
      });
      await (store as { flush?: () => Promise<void> }).flush?.();

      const approvals = await getApprovalsDashboard({ projectId: "proj_serai" });

      expect(result.approval?.id).toBeTruthy();
      expect(approvals.kind).toBe("demo");
      if (approvals.kind !== "demo") throw new Error("expected demo approval dashboard");
      const row = approvals.data.approvals.find((approval) => approval.id === result.approval?.id);
      expect(row?.inspectionSummary).toMatchObject({
        recommendedAction: "needs_approval",
        maxSeverity: "high"
      });
      const destructiveSignal = row?.inspectionReasons.find(
        (reason) => reason.inspector === "destructive_shell" && reason.signal === "needs_approval"
      ) as (ApprovalDashboardRow["inspectionReasons"][number] & {
        confidence?: number;
        remediationHint?: string;
      }) | undefined;
      expect(destructiveSignal).toMatchObject({
        severity: "high",
        confidence: expect.any(Number),
        remediationHint: expect.any(String)
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// lib/dao/dashboard.ts is a re-export surface over one module per dashboard. Consumers keep
// importing the surface, so its names are the contract; the source pins above read the family.
describe("dashboard DAO re-export surface", () => {
  const RUNTIME_EXPORTS = [
    "buildPositionsView",
    "getApprovalsDashboard",
    "getCrewDashboard",
    "getHealthDashboard",
    "getLifecycleDashboard",
    "getMembersDashboard",
    "getPositionsDashboard",
    "getReceiptsDashboard",
    "getWorkspaceDashboard",
    "resolveDashboardProjectLookup",
    "resolveDashboardWorkspaceLookup"
  ];
  const TYPE_EXPORTS = [
    "ApprovalDashboard",
    "ApprovalDashboardRow",
    "CrewDashboard",
    "HealthDashboard",
    "LifecycleDashboard",
    "MembersDashboard",
    "PositionsDashboard",
    "ReceiptDashboard",
    "WorkspaceDashboard"
  ];

  it("exports exactly the runtime names it exported as a single file, all callable", async () => {
    const surface = await import("../lib/dao/dashboard") as Record<string, unknown>;

    expect(Object.keys(surface).sort()).toEqual(RUNTIME_EXPORTS);
    for (const name of RUNTIME_EXPORTS) expect(typeof surface[name], name).toBe("function");
  });

  it.each(TYPE_EXPORTS)("still exports the %s type", (name) => {
    const surface = dashboardDaoFiles()[0]!;

    expect(surface.path).toBe("dashboard.ts");
    expect(surface.source).toMatch(new RegExp(`\\btype ${name}\\b`));
  });

  it("holds no logic of its own, so every source pin has to read the modules behind it", () => {
    const [surface, ...modules] = dashboardDaoFiles();

    expect(surface!.source).not.toMatch(/\bfunction\b|=>|^import /m);
    expect(surface!.source).not.toMatch(/export \*/);
    // Every statement is a named re-export from a module in lib/dao/dashboard/.
    const statements = surface!.source.replace(/^\/\/.*$/gm, "").split(";").map((statement) => statement.trim()).filter(Boolean);
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).toMatch(/^export \{[^}]+\} from "\.\/dashboard\/[a-z-]+"$/);
    }
    const reexported = new Set([...surface!.source.matchAll(/from "\.\/(dashboard\/[a-z-]+)"/g)].map((match) => `${match[1]}.ts`));
    for (const path of reexported) expect(modules.map((file) => file.path)).toContain(path);
    // The family reader lists the directory: it must see more than the surface.
    expect(modules.length).toBeGreaterThanOrEqual(reexported.size);
    expect(readDashboardDaoFamily().length).toBeGreaterThan(surface!.source.length * 10);
  });

  it("keeps the modules off the surface they are re-exported from (no import cycle)", () => {
    const [, ...modules] = dashboardDaoFiles();

    for (const file of modules) {
      expect(file.source, file.path).not.toMatch(/from\s+["'](?:\.\.\/dashboard|@\/lib\/dao\/dashboard|\.\.\/\.\.\/dao\/dashboard)["']/);
    }
  });

  it("keeps the shared scope gate in one module that every live reader goes through", () => {
    const files = dashboardDaoFiles();
    const scope = files.find((file) => file.path === "dashboard/scope.ts");

    expect(scope?.source).toContain("export async function resolveScope");
    expect(scope?.source).toContain("await resolveWebScope(db, input)");
    // No module reaches the request client for live rows without importing the shared gate.
    for (const file of files.slice(1)) {
      if (!file.source.includes("getRequestDbClient")) continue;
      expect(file.source, file.path).toMatch(/import \{[^}]*\bresolveScope\b[^}]*\} from "\.\/scope"/);
      expect(file.source, file.path).not.toMatch(/\bresolveWebScope\b|\bgetDbClient\b/);
    }
  });
});
