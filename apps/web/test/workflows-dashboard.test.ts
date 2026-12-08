// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { createElement } from "react";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDemoDataset, createReceipt, JsonlHubStore, planWorkflowScheduleRun, planWorkflowTaskClaim } from "@serai/core";

// The schedules surface merged into /automations (?kind=schedule); the page
// uses next/link for its filter tabs, so render it as a plain anchor — this is
// a rendering shim only, the DAO chain below stays real (JSONL store).
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) =>
    createElement("a", { href, ...(rest as Record<string, unknown>) }, children as never)
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams()
}));

import { AutomationsPageClient } from "../app/app/automations/page-client";
import { getWorkflowsDashboard, WORKFLOW_SCHEDULE_ROW_LIMIT } from "../lib/dao/workflows";
import { APP_BASE, navItems, resolveActiveNav } from "../lib/nav";
import { resetDbClientForTesting } from "../lib/db";
import { createTestQueryClient, renderWithHubProviders, seedDashboard } from "./helpers/render-with-hub-providers";

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

function seedStore(path: string) {
  const store = new JsonlHubStore(createDemoDataset(), path);
  const schedule = store.createWorkflowSchedule({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "web",
    name: "Dashboard schedule",
    targetKind: "recipe",
    targetRecipeSlug: "governed-release-review",
    paramValues: { branch: "main" },
    nextRunAt: "2026-05-25T09:00:00.000Z"
  }).schedule;
  const task = store.delegateTask({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "web",
    instructions: "Review dashboard task status",
    targetToolName: "github.push_branch",
    idempotencyKey: "dashboard-delegate"
  }).task;
  const run = store.startRun({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "web",
    title: "Dashboard artifact source"
  });
  const sourceReceipt = store.appendReceipt(createReceipt({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    toolName: "hub_dashboard_source",
    riskLevel: "read",
    status: "executed",
    input: { source: "dashboard-test" },
    outputHash: "dashboard_hash"
  }));
  const artifact = store.createCompactionArtifact({
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    actorId: "agent_codex",
    surface: "web",
    kind: "run-summary",
    title: "Dashboard artifact",
    summary: "Workflow dashboard compaction summary.",
    runId: run.run.id,
    sourceRunId: run.run.id,
    sourceReceiptIds: [sourceReceipt.id],
    content: { note: "dashboard" }
  }).artifact;
  return { schedule, task, artifact };
}

describe("apps/web workflow dashboard", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("lists schedules, delegated task status, and compaction artifacts from runtime state", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const seeded = seedStore(storePath);
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard();
      expect(dashboard.source).toBe("demo");
      expect(dashboard.schedules.map((schedule) => schedule.id)).toContain(seeded.schedule.id);
      expect(dashboard.tasks.map((task) => task.id)).toContain(seeded.task.id);
      expect(dashboard.artifacts.map((artifact) => artifact.id)).toContain(seeded.artifact.id);
      expect(dashboard.stats.waitingApproval).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([undefined, "web"] as const)("never carries a schedule's run claim token in the dashboard (surface %s)", async (surface) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-claim-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const now = "2026-05-25T09:00:00.000Z";
      const claim = "claim-probe-3a6f-listing-must-not-carry-this";
      const seeded = seedStore(storePath);
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      // A due run takes its claim by writing the planned row; until the run is materialized the row
      // holds a live token.
      const plan = planWorkflowScheduleRun(store.snapshot(), {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "web", scheduleId: seeded.schedule.id, now
      }, claim);
      if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
      store.appendWorkflowSchedule(plan.claimedSchedule);
      expect(readFileSync(storePath, "utf8")).toContain(claim);
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard({ surface });
      const listed = dashboard.schedules.find((schedule) => schedule.id === seeded.schedule.id);
      expect(listed).toBeDefined();
      for (const schedule of dashboard.schedules) expect(Object.keys(schedule)).not.toContain("claimToken");
      expect(JSON.stringify(dashboard.schedules)).not.toContain(claim);
      // The rest of the claim state and the stored payload field read as before.
      expect(listed).toMatchObject({
        claimedByActorId: "agent_codex",
        claimLeaseExpiresAt: "2026-05-25T09:15:00.000Z",
        paramValues: { branch: "main" },
        lease: { state: "expired", owned: false, recoveryAction: "rerun-same-slot", claimAtomicity: "local-file-linearizable" }
      });
      expect(dashboard.stats.schedules).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    [undefined, "agent_codex"],
    ["web", "agent_codex"],
    [undefined, "agent_claude_code"],
    [undefined, "agent_readonly"]
  ] as const)("never carries a task's claim token in the dashboard (surface %s, viewer %s)", async (surface, viewer) => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-task-claim-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const now = "2026-05-25T09:00:00.000Z";
      const claim = "claim-probe-7b1d-dashboard-must-not-carry-this";
      seedStore(storePath);
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      const task = store.delegateTask({
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "web",
        instructions: "Claimed dashboard task probe", idempotencyKey: "dashboard-claimed-task", now
      }).task;
      // A claim writes the planned row, token included; the row holds it until the task ends.
      const plan = planWorkflowTaskClaim(store.snapshot(), {
        workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", taskId: task.id, now
      }, claim);
      if (plan.kind !== "claim") throw new Error(`expected a claim plan, got ${plan.kind}`);
      store.appendWorkflowTask(plan.claimedTask);
      expect(readFileSync(storePath, "utf8")).toContain(claim);
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard({ surface, actorId: viewer });
      const listed = dashboard.tasks.find((item) => item.id === task.id);
      expect(listed).toBeDefined();
      for (const row of dashboard.tasks) expect(Object.keys(row)).not.toContain("claimToken");
      expect(JSON.stringify(dashboard)).not.toContain(claim);
      // The rest of the row reads as before: who holds the claim, until when, and the task itself.
      expect(listed).toMatchObject({
        status: "running",
        claimedByActorId: "agent_codex",
        claimLeaseExpiresAt: "2026-05-25T09:15:00.000Z"
      });
      expect(listed!.delegation?.taskId).toBe(task.id);
      const { claimToken: _claimToken, ...storedWithoutToken } = new JsonlHubStore(createDemoDataset(), storePath)
        .snapshot().workflowTasks.find((item) => item.id === task.id)!;
      expect(_claimToken).toBe(claim);
      const { delegation: _delegation, recovery, ...listedRow } = listed!;
      expect(recovery).toMatchObject({ taskStatus: "running", lease: { state: "expired", owned: false, recoveryAction: "reclaim", claimAtomicity: "local-file-linearizable" }, run: { id: task.runId }, delegation: { id: task.delegationId } });
      expect(listedRow).toEqual(storedWithoutToken);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("lists an unclaimed task with every field it had", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-task-unclaimed-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const seeded = seedStore(storePath);
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard();
      const { delegation, recovery, ...listedRow } = dashboard.tasks.find((item) => item.id === seeded.task.id)!;
      expect(recovery).toMatchObject({ taskStatus: seeded.task.status, lease: { state: "unclaimed", owned: false, claimAtomicity: "local-file-linearizable" } });
      expect(listedRow).toEqual(seeded.task);
      expect(delegation?.taskId).toBe(seeded.task.id);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("filters schedules, tasks, artifacts, and stats by dashboard surface", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-surface-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      const webSchedule = store.createWorkflowSchedule({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "web",
        name: "Web schedule",
        targetKind: "recipe",
        targetRecipeSlug: "governed-release-review",
        nextRunAt: "2026-05-25T09:00:00.000Z"
      }).schedule;
      store.createWorkflowSchedule({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        name: "Codex schedule",
        targetKind: "recipe",
        targetRecipeSlug: "governed-release-review",
        nextRunAt: "2026-05-25T09:00:00.000Z"
      });
      const webTask = store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "web",
        instructions: "Web-only task",
        idempotencyKey: "web-surface-task"
      }).task;
      store.delegateTask({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        instructions: "Codex-only task",
        idempotencyKey: "codex-surface-task"
      });
      const receipt = store.appendReceipt(createReceipt({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        toolName: "hub_dashboard_source",
        riskLevel: "read",
        status: "executed",
        input: { source: "surface-test" },
        outputHash: "surface_hash"
      }));
      const webRun = store.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "web",
        title: "Web artifact source"
      });
      const codexRun = store.startRun({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        title: "Codex artifact source"
      });
      const webArtifact = store.createCompactionArtifact({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "web",
        kind: "run-summary",
        title: "Web artifact",
        summary: "Visible on web.",
        runId: webRun.run.id,
        sourceRunId: webRun.run.id,
        sourceReceiptIds: [receipt.id],
        content: {}
      }).artifact;
      store.createCompactionArtifact({
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        actorId: "agent_codex",
        surface: "codex",
        kind: "run-summary",
        title: "Codex artifact",
        summary: "Hidden from web.",
        runId: codexRun.run.id,
        sourceRunId: codexRun.run.id,
        sourceReceiptIds: [receipt.id],
        content: {}
      });
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard({ surface: "web" });

      expect(dashboard.schedules.map((schedule) => schedule.id)).toEqual([webSchedule.id]);
      expect(dashboard.tasks.map((task) => task.id)).toEqual([webTask.id]);
      expect(dashboard.artifacts.map((artifact) => artifact.id)).toEqual([webArtifact.id]);
      expect(dashboard.stats).toMatchObject({
        schedules: 1,
        activeSchedules: 1,
        openTasks: 1,
        compactionArtifacts: 1
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("bounds schedule rows while preserving full scoped schedule stats", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-limit-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      for (let index = 0; index < WORKFLOW_SCHEDULE_ROW_LIMIT + 6; index += 1) {
        store.createWorkflowSchedule({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "web",
          name: `Dashboard schedule ${index}`,
          targetKind: "recipe",
          targetRecipeSlug: "governed-release-review",
          paramValues: { branch: "main" },
          nextRunAt: `2026-05-${String(index + 1).padStart(2, "0")}T09:00:00.000Z`
        });
      }
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard();

      expect(dashboard.schedules).toHaveLength(WORKFLOW_SCHEDULE_ROW_LIMIT);
      expect(dashboard.stats.schedules).toBeGreaterThanOrEqual(WORKFLOW_SCHEDULE_ROW_LIMIT + 6);
      expect(dashboard.stats.activeSchedules).toBeGreaterThanOrEqual(WORKFLOW_SCHEDULE_ROW_LIMIT + 6);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("lists schedules by instant when a legacy row carries a UTC offset", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-order-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const dataset = createDemoDataset();
      const store = new JsonlHubStore(dataset, storePath);
      const make = (name: string) =>
        store.createWorkflowSchedule({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "web",
          name,
          targetKind: "recipe",
          targetRecipeSlug: "governed-release-review",
          paramValues: { branch: "main" },
          nextRunAt: "2026-05-25T09:00:00.000Z"
        }).schedule;
      const offsetRow = make("Offset row");
      const zRow = make("Z row");
      // Stored rows are canonical UTC today; an older row can still hold the offset form. Rewrite the
      // persisted events, since the dashboard reads the store from disk. 10:00+03:00 is 07:00Z, which is
      // before 08:00Z although "2026-05-25T10" sorts after "2026-05-25T08".
      const raw = readFileSync(storePath, "utf8");
      const lines = raw.split("\n").map((line) => {
        if (!line.includes(offsetRow.id)) return line;
        return line.split("2026-05-25T09:00:00.000Z").join("2026-05-25T10:00:00+03:00");
      });
      lines.forEach((line, index) => {
        if (line.includes(zRow.id)) lines[index] = line.split("2026-05-25T09:00:00.000Z").join("2026-05-25T08:00:00.000Z");
      });
      writeFileSync(storePath, lines.join("\n"));
      process.env.SERAI_STORE_PATH = storePath;

      const dashboard = await getWorkflowsDashboard();
      const ids = dashboard.schedules.map((schedule) => schedule.id);
      expect(ids.indexOf(offsetRow.id)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(offsetRow.id)).toBeLessThan(ids.indexOf(zRow.id));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("orders equal instants by their string and lists a value that is not an instant last, without throwing", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-total-order-"));
    try {
      const storePath = join(tempDir, "events.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), storePath);
      const placeholder = "2026-05-25T09:00:00.000Z";
      // Spellings a stored row can hold, keyed by the row name. Listed in the expected order:
      // 06:30Z, then the two spellings of 07:00Z by string ("…07:00…Z" < "…10:00…+03:00"), then the
      // values the strict parser refuses, by string.
      const expected: Array<[string, string]> = [
        ["Negative offset", "2026-05-25T03:30:00-03:00"],
        ["Seven Z", "2026-05-25T07:00:00.000Z"],
        ["Seven offset", "2026-05-25T10:00:00+03:00"],
        ["Impossible date", "2026-02-30T00:00:00.000Z"],
        ["Not a timestamp", "not-a-timestamp"]
      ];
      // Created in reverse so the expected order is not the insertion order.
      const created = [...expected].reverse().map(([name, nextRunAt]) => ({
        nextRunAt,
        id: store.createWorkflowSchedule({
          workspaceId: "ws_demo",
          projectId: "proj_serai",
          actorId: "agent_codex",
          surface: "web",
          name,
          targetKind: "recipe",
          targetRecipeSlug: "governed-release-review",
          paramValues: { branch: "main" },
          nextRunAt: placeholder
        }).schedule.id
      }));
      const rewritten = readFileSync(storePath, "utf8").split("\n").map((line) => {
        const row = created.find((item) => line.includes(item.id));
        return row ? line.split(placeholder).join(row.nextRunAt) : line;
      });
      writeFileSync(storePath, rewritten.join("\n"));
      process.env.SERAI_STORE_PATH = storePath;

      const ours = new Set(created.map((item) => item.id));
      const listed = async () => (await getWorkflowsDashboard()).schedules.filter((schedule) => ours.has(schedule.id));
      const first = await listed();

      expect(first.map((schedule) => schedule.nextRunAt)).toEqual(expected.map(([, nextRunAt]) => nextRunAt));
      expect(first.map((schedule) => schedule.name)).toEqual(expected.map(([name]) => name));
      expect((await listed()).map((schedule) => schedule.id)).toEqual(first.map((schedule) => schedule.id));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([
    ["active", "2026-10-09T12:00:30.000Z", "Lease active"],
    ["expired", "2026-10-09T12:01:00.000Z", "Lease expired"],
    ["invalid", "2026-10-09T12:01:00.000Z", "Ownership unresolved"]
  ])("renders %s lease ownership separately from a running task", async (state, observedAt, label) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-10-09T12:00:00.000Z");
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-lease-label-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      const store = new JsonlHubStore(createDemoDataset(), process.env.SERAI_STORE_PATH);
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex", surface: "web" as const };
      const delegated = store.delegateTask({ ...scope, instructions: "Visible lease ownership", assignedActorId: scope.actorId });
      const claimed = store.claimWorkflowTask({ ...scope, taskId: delegated.task.id, leaseSeconds: 60 });
      if (state === "invalid") store.appendWorkflowTask({ ...claimed.task, claimLeaseExpiresAt: "unavailable" });
      vi.setSystemTime(observedAt);
      const workflows = await getWorkflowsDashboard();
      const client = createTestQueryClient();
      seedDashboard(client, "automations", { triggers: { source: "demo", triggers: [], inboundEvents: [] }, workflows });
      const html = renderWithHubProviders(createElement(AutomationsPageClient), { client });
      expect(html).toContain(label);
      expect(html).toContain("running");
      expect(html).toContain("Claim coordination: one local file");
      expect(html).not.toContain(claimed.task.claimToken!);
    } finally { rmSync(tempDir, { recursive: true, force: true }); }
  });

  it("renders schedules, tasks, and artifacts on the merged Automations surface", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "serai-web-workflows-page-"));
    try {
      process.env.SERAI_STORE_PATH = join(tempDir, "events.jsonl");
      seedStore(process.env.SERAI_STORE_PATH);

      const workflows = await getWorkflowsDashboard();
      const client = createTestQueryClient();
      seedDashboard(client, "automations", {
        triggers: { source: "demo", triggers: [], inboundEvents: [] },
        workflows
      });

      const html = renderWithHubProviders(createElement(AutomationsPageClient), { client });
      expect(html).toContain("Dashboard schedule");
      expect(html).toContain("Dashboard artifact");
      expect(html).toContain("waiting_approval");
      // Schedules is no longer its own nav facet — the merged surface owns the
      // automations area landing and /schedules redirects (merged-routes.test.ts).
      expect(navItems.some((navItem) => navItem.href === `${APP_BASE}/schedules`)).toBe(false);
      const resolved = resolveActiveNav(`${APP_BASE}/automations`);
      expect(resolved?.area.id).toBe("automations");
      expect(resolved?.isAreaLanding).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
