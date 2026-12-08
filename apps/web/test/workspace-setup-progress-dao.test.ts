// Domain persistence fixture: isolate the web configuration wall; production
// anonymous JSONL refusal is exercised without mocks in execution-trust.test.ts.
vi.mock("../lib/data-source-coherence", async () => {
  const actual = await vi.importActual<typeof import("../lib/data-source-coherence")>("../lib/data-source-coherence");
  return { ...actual, assertCoherentDataSource: (source: Parameters<typeof actual.assertCoherentDataSource>[0]) =>
    actual.assertCoherentDataSource(source, { env: { ...process.env, SERAI_STORE_PATH: undefined } }) };
});

import { vi } from "vitest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETUP_STEP_KEYS } from "@serai/core";
import type { SetupStepKey, SetupStepStatus, WorkspaceSetupStep } from "@serai/core";
import { resetDbClientForTesting } from "../lib/db";
import { flushRuntimeStore, loadRuntimeStore } from "../lib/runtime-store";
import {
  getWorkspaceSetupProgress,
  resolveWorkspaceSetupStepEvidence
} from "../lib/dao/workspace-setup-progress";

// PRD operator-activation-loop E3 (web read model). The DAO must always expose the fixed 7-step
// ladder (E3.A1), overlay optional explicitly-advanced/skipped rows from
// workspace_setup_progress so progress survives a reload (E3.A5), and DERIVE required-step
// completion from observable workspace state so an already-active workspace is not nagged.

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

const SCOPE = { workspaceId: "ws_demo", projectId: "proj_serai" };

async function advance(stepKey: SetupStepKey, status: SetupStepStatus): Promise<void> {
  const store = await loadRuntimeStore(SCOPE);
  // The store injects the dataset; callers pass only the step intent.
  store.advanceWorkspaceSetupStep({
    workspaceId: "ws_demo",
    actorId: "agent_codex",
    stepKey,
    status
  });
  await flushRuntimeStore(store);
}

describe("workspace setup-progress DAO", () => {
  const original: Record<string, string | undefined> = {};
  let dir: string | undefined;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    dir = mkdtempSync(join(tmpdir(), "serai-web-setup-"));
    process.env.SERAI_STORE_PATH = join(dir, "store.jsonl");
    resetDbClientForTesting();
  });

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("always exposes the fixed 7-step ladder in canonical order (E3.A1)", async () => {
    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    expect(dashboard.steps).toHaveLength(7);
    expect(dashboard.steps.map((step) => step.stepKey)).toEqual(SETUP_STEP_KEYS);
    expect(dashboard.steps.map((step) => step.position)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    // The four activation-critical steps are required; the gated-action demo is optional.
    expect(dashboard.requiredTotal).toBe(4);
    expect(dashboard.plannedSurfaces).toContain("cursor");
  });

  it("derives required-step completion from observable workspace state", async () => {
    // The demo workspace already has a project + connected agents, so create_project/connect_agent
    // auto-complete without any persisted row (the wizard would not nag an active workspace).
    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    const createProject = dashboard.steps.find((step) => step.stepKey === "create_project")!;
    const connectAgent = dashboard.steps.find((step) => step.stepKey === "connect_agent")!;
    expect(createProject.status).toBe("complete");
    expect(createProject.provenance).toBe("derived");
    expect(connectAgent.status).toBe("complete");
    expect(connectAgent.provenance).toBe("derived");
  });

  it("does not derive the gated-action steps from a pending approval (no false positive on the unrun demo)", async () => {
    // The demo workspace's approvals are all pending, so the gated-action demo has not run: the
    // first_approval step must NOT auto-complete and view_receipt has no decision receipt to link.
    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    const approval = dashboard.steps.find((step) => step.stepKey === "first_approval")!;
    const receipt = dashboard.steps.find((step) => step.stepKey === "view_receipt")!;
    expect(approval.status).toBe("pending");
    expect(approval.provenance).toBe("pending");
    expect(receipt.status).toBe("pending");
    expect(receipt.receiptId).toBeUndefined();
    expect(dashboard.signals.decidedApprovals).toBe(0);
  });

  it("derives first_approval from a decided approval and links its decision receipt on view_receipt (E3.A4)", async () => {
    // Drive a real request → human decide cycle on the seeded demo approval. ownerOverride records
    // (does not bypass) separation of duties: the solo operator owns the requesting agent.
    const store = await loadRuntimeStore(SCOPE);
    // The demo approval's request lifetime ended on 2026-05-19, and a lapsed pending approval can
    // no longer be granted (B-C3-LAPSED-APPROVAL-DECISION): keep this one live for the decision.
    for (const approval of store.snapshot().approvals) {
      if (approval.id === "approval_github_push") approval.expiresAt = "2099-01-01T00:00:00.000Z";
    }
    store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_serai",
      actorId: "agent_codex",
      approvalId: "approval_github_push",
      decision: "approved",
      ownerOverride: true
    });
    await flushRuntimeStore(store);

    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    const approval = dashboard.steps.find((step) => step.stepKey === "first_approval")!;
    const viewReceipt = dashboard.steps.find((step) => step.stepKey === "view_receipt")!;

    // A genuinely-decided approval is observable proof the gated-action demo ran ⇒ first_approval
    // auto-completes (the wizard stops nagging an operator who already did it).
    expect(approval.status).toBe("complete");
    expect(approval.provenance).toBe("derived");
    expect(dashboard.signals.decidedApprovals).toBe(1);

    // A page view is unobservable, so view_receipt stays actionable — it only gains the deep link to
    // the single resulting decision receipt (E3.A4 / N3: one receipt, not a Decision Trail).
    const reloaded = await loadRuntimeStore(SCOPE);
    const decided = reloaded.snapshot().approvals.find((item) => item.id === "approval_github_push")!;
    expect(decided.status).toBe("approved");
    expect(decided.decisionReceiptId).toBeTruthy();
    expect(viewReceipt.status).toBe("pending");
    expect(viewReceipt.receiptId).toBe(decided.decisionReceiptId);
  });

  it("does not derive first_approval from a sibling project's decided approval", async () => {
    const siblingScope = { workspaceId: "ws_demo", projectId: "proj_avenoxos" };
    const store = await loadRuntimeStore(siblingScope);
    // A decision is bound to the current principal's project. Every demo actor is pinned to
    // proj_serai, so a workspace-level actor of the same owner decides the sibling approval.
    const workspaceActor = structuredClone(store.snapshot().actors.find((actor) => actor.id === "agent_codex")!);
    delete workspaceActor.projectId;
    store.appendActor({ ...workspaceActor, id: "agent_workspace_operator" });
    const { approval } = store.requestApproval({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_codex",
      surface: "codex",
      toolName: "github.push_branch",
      riskLevel: "write",
      reason: "Sibling project approval should not complete the Serai setup wizard."
    });
    const { receipt } = store.decideApproval({
      workspaceId: "ws_demo",
      projectId: "proj_avenoxos",
      actorId: "agent_workspace_operator",
      approvalId: approval.id,
      decision: "approved",
      ownerOverride: true
    });
    await flushRuntimeStore(store);

    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    const approvalStep = dashboard.steps.find((step) => step.stepKey === "first_approval")!;
    const viewReceipt = dashboard.steps.find((step) => step.stepKey === "view_receipt")!;

    expect(approvalStep.status).toBe("pending");
    expect(approvalStep.provenance).toBe("pending");
    expect(viewReceipt.receiptId).toBeUndefined();
    expect(dashboard.signals.decidedApprovals).toBe(0);
    expect(receipt.projectId).toBe("proj_avenoxos");
  });

  it("overlays an explicitly advanced step and persists it (E3.A5 — survives reload)", async () => {
    await advance("first_invoke", "complete");
    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    const invoke = dashboard.steps.find((step) => step.stepKey === "first_invoke")!;
    expect(invoke.status).toBe("complete");
    expect(invoke.provenance).toBe("persisted");
    expect(invoke.completedAt).toBeTruthy();
  });

  it("does not accept persisted completion as evidence for a required step", async () => {
    const persistedComplete: WorkspaceSetupStep = {
      id: "setup-install",
      workspaceId: "ws_demo",
      scope: "global",
      ownerId: "owner_demo",
      stepKey: "install_tool",
      position: 4,
      status: "complete",
      completedAt: "2026-07-01T00:00:00.000Z",
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z"
    };

    const resolution = resolveWorkspaceSetupStepEvidence(persistedComplete, {
      required: true,
      persisted: true,
      evidenceComplete: false
    });

    expect(resolution.step.status).toBe("pending");
    expect(resolution.provenance).toBe("pending");
    expect(resolution.step.completedAt).toBeUndefined();
  });

  it("records a skipped optional step as skipped, not complete", async () => {
    await advance("first_approval", "skipped");
    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    const approval = dashboard.steps.find((step) => step.stepKey === "first_approval")!;
    expect(approval.status).toBe("skipped");
    expect(approval.provenance).toBe("persisted");
    // A skip never satisfies a required step, and first_approval is optional anyway, so a skip must
    // not appear in the required tally.
    expect(approval.completedAt).toBeUndefined();
  });

  it("reports activationComplete consistently with remainingRequired", async () => {
    const dashboard = await getWorkspaceSetupProgress(SCOPE);
    expect(dashboard.activationComplete).toBe(dashboard.remainingRequired.length === 0);
    expect(dashboard.requiredComplete).toBe(dashboard.requiredTotal - dashboard.remainingRequired.length);
  });
});
