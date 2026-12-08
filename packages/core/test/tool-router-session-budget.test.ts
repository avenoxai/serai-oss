import { describe, expect, it } from "vitest";
import { createDemoDataset } from "../src/fixtures.js";
import { InMemoryHubStore } from "../src/store.js";
import {
  applySessionBudgetSpend,
  checkSessionBudget
} from "../src/tool-router/session-budget.js";
import type { RiskLevel, SessionBudget } from "../src/index.js";

const WORKSPACE_ID = "ws_demo";
const PROJECT_ID = "proj_serai";
const ACTOR_ID = "agent_codex";
const NOW = "2026-07-05T02:14:00.000Z";

function storeWithRun(sessionBudget?: SessionBudget, projectId: string | undefined = PROJECT_ID) {
  const store = new InMemoryHubStore(createDemoDataset());
  const run = store.startRun({
    workspaceId: WORKSPACE_ID,
    projectId,
    actorId: ACTOR_ID,
    surface: "codex",
    title: "Budgeted run",
    sessionBudget,
    now: NOW
  }).run;
  return { store, run };
}

function check(input: {
  store: InMemoryHubStore;
  runId: string;
  projectId?: string;
  riskLevel: RiskLevel;
  consumingApproval?: boolean;
}) {
  const projectId = Object.prototype.hasOwnProperty.call(input, "projectId") ? input.projectId : PROJECT_ID;
  return checkSessionBudget({
    store: input.store,
    workspaceId: WORKSPACE_ID,
    projectId,
    runId: input.runId,
    riskLevel: input.riskLevel,
    consumingApproval: input.consumingApproval ?? false
  });
}

function spend(store: InMemoryHubStore, runId: string) {
  return store.snapshot().runs.find((item) => item.id === runId)?.sessionBudgetSpend;
}

describe("tool-router session budget helpers", () => {
  it("allows reads, missing runs, and unbudgeted runs without spending counters", () => {
    const { store, run } = storeWithRun({ maxWrites: 0, maxExternal: 0, maxApprovalsAutoConsumed: 0 });
    const unbudgeted = store.startRun({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      actorId: ACTOR_ID,
      surface: "codex",
      title: "Unbudgeted run",
      now: NOW
    }).run;

    expect(check({ store, runId: run.id, riskLevel: "read", consumingApproval: true })).toEqual({ ok: true });
    expect(check({ store, runId: "missing_run", riskLevel: "write" })).toEqual({ ok: true });
    expect(check({ store, runId: unbudgeted.id, riskLevel: "write" })).toEqual({ ok: true });

    applySessionBudgetSpend({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      runId: run.id,
      riskLevel: "read",
      consumedApproval: false
    });
    expect(spend(store, run.id)).toEqual({ writesUsed: 0, externalUsed: 0, approvalsAutoConsumed: 0 });
  });

  it("blocks exhausted write, external, destructive, and approval-auto-consume budgets with exact reasons", () => {
    const { store, run } = storeWithRun({
      maxWrites: 0,
      maxExternal: 0,
      maxApprovalsAutoConsumed: 0,
      allowDestructive: false
    });

    expect(check({ store, runId: run.id, riskLevel: "write" })).toEqual({
      ok: false,
      code: "budget_exhausted",
      reason: "Session write budget exhausted."
    });
    expect(check({ store, runId: run.id, riskLevel: "external" })).toEqual({
      ok: false,
      code: "budget_exhausted",
      reason: "Session external-call budget exhausted."
    });
    expect(check({ store, runId: run.id, riskLevel: "destructive" })).toEqual({
      ok: false,
      code: "budget_exhausted",
      reason: "Session budget forbids destructive tool calls."
    });
    expect(check({ store, runId: run.id, riskLevel: "write", consumingApproval: true })).toEqual({
      ok: false,
      code: "budget_exhausted",
      reason: "Session auto-approval budget exhausted."
    });
  });

  it("matches project callers to project or global runs but isolates projectless callers from project runs", () => {
    const projectRun = storeWithRun({ maxWrites: 0 }, PROJECT_ID);
    const globalRun = storeWithRun({ maxWrites: 0 }, undefined);

    expect(check({ store: projectRun.store, runId: projectRun.run.id, projectId: PROJECT_ID, riskLevel: "write" })).toMatchObject({
      ok: false,
      reason: "Session write budget exhausted."
    });
    expect(check({ store: projectRun.store, runId: projectRun.run.id, projectId: undefined, riskLevel: "write" })).toEqual({
      ok: true
    });
    expect(check({ store: globalRun.store, runId: globalRun.run.id, projectId: PROJECT_ID, riskLevel: "write" })).toMatchObject({
      ok: false,
      reason: "Session write budget exhausted."
    });
  });

  it("increments write, external, and consumed-approval spend from missing spend defaults", () => {
    const { store, run } = storeWithRun({ maxWrites: 5, maxExternal: 5, maxApprovalsAutoConsumed: 5 });
    store.appendRun({ ...run, sessionBudgetSpend: undefined });

    applySessionBudgetSpend({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      runId: run.id,
      riskLevel: "destructive",
      consumedApproval: true
    });
    expect(spend(store, run.id)).toEqual({ writesUsed: 1, externalUsed: 0, approvalsAutoConsumed: 1 });

    applySessionBudgetSpend({
      store,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      runId: run.id,
      riskLevel: "external",
      consumedApproval: false
    });
    expect(spend(store, run.id)).toEqual({ writesUsed: 1, externalUsed: 1, approvalsAutoConsumed: 1 });
  });
});
