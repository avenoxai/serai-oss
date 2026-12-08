import {
  SETUP_STEP_SEQUENCE,
  listWorkspaceSetupSteps,
  summarizeSetupActivation,
  type SetupStepKey,
  type SetupStepStatus,
  type WorkspaceSetupStep
} from "@serai/core";
import { authorizeWebViewer } from "../actor-auth";
import { getRequestDbClient } from "../request-context";
import { loadRuntimeStoreSnapshot } from "../runtime-store";
import { resolveWebScope } from "../scope-resolver";

// PRD operator-activation-loop E3 — the first-run wizard's read model. The wizard sequences the
// EXISTING activation primitives (enroll/claim/install/invoke/approve) and tracks where the
// operator is in a fixed 7-step ladder. Progress is read from workspace_setup_progress (persisted
// rows survive a reload — E3.A5); steps the operator has not explicitly advanced are DERIVED from
// observable workspace state (a project exists, an agent connected, a tool installed) so an
// already-active workspace is not nagged by the wizard and a fresh one is guided through it.

// Not-yet-installable surfaces (mirror apps/cli/src/onboard.ts `plannedOnboardSurfaces`). E3.A6:
// the wizard renders these as non-actionable so the connect step never dead-ends on a surface
// with no installer (and never steers to a Composio OAuth redirect with no web callback — N7).
export const PLANNED_SETUP_SURFACES = ["cursor", "chatgpt-desktop", "claude-desktop", "openclaw"] as const;

const REQUIRED_BY_KEY = new Map(SETUP_STEP_SEQUENCE.map((step) => [step.key, step.required]));

/** How a step's status was resolved: explicitly advanced/skipped, auto-derived, or not-yet-reached. */
export type SetupStepProvenance = "persisted" | "derived" | "pending";

export type WorkspaceSetupStepView = {
  stepKey: SetupStepKey;
  position: number;
  required: boolean;
  status: SetupStepStatus;
  provenance: SetupStepProvenance;
  completedAt?: string;
  receiptId?: string;
};

export type WorkspaceSetupProgressDashboard = {
  source: "demo" | "supabase";
  // Identity + scope for the wizard's advance_setup_step mutation (resolved server-side via
  // authorizeWebViewer so the wizard POSTs as the real acting agent, not a client-asserted id).
  actorId: string;
  workspaceId: string;
  projectId: string;
  steps: WorkspaceSetupStepView[];
  requiredTotal: number;
  requiredComplete: number;
  completedCount: number;
  remainingRequired: SetupStepKey[];
  /** True once every REQUIRED step is complete; the command-center gate stops routing here (E3.A5). */
  activationComplete: boolean;
  plannedSurfaces: string[];
  /** Observable signals the wizard surfaces ("looks like you already did this") and derivation uses. */
  signals: { projects: number; agents: number; installs: number; decidedApprovals: number };
};

export function resolveWorkspaceSetupStepEvidence(
  step: WorkspaceSetupStep,
  input: { required: boolean; persisted: boolean; evidenceComplete: boolean }
): { step: WorkspaceSetupStep; provenance: SetupStepProvenance } {
  if (input.required) {
    if (input.evidenceComplete) {
      return { step: { ...step, status: "complete" }, provenance: "derived" };
    }
    return {
      step: { ...step, status: "pending", completedAt: undefined, receiptId: undefined },
      provenance: "pending"
    };
  }
  if (input.persisted) return { step, provenance: "persisted" };
  if (input.evidenceComplete) {
    return { step: { ...step, status: "complete" }, provenance: "derived" };
  }
  return { step, provenance: "pending" };
}

// Setup steps (execution) + the derivation signals: projects/agents (kernel), installs
// (capabilities), and the decided-approval cycle that backs the first_approval / view_receipt
// pair (approvals + receipts). Loading approvals/receipts lets E3.A4 surface the *decision*
// receiptId on the view_receipt step without re-querying.
// Read-only: getWorkspaceSetupProgress derives its view purely from the snapshot and never
// flushes, so it is served from the shared read snapshot (short TTL). See lib/runtime-snapshot-cache.ts.
async function loadStore(scope: { workspaceId?: string; projectId?: string }) {
  return loadRuntimeStoreSnapshot(scope, { sections: ["kernel", "capabilities", "execution", "approvals", "receipts"] });
}

function emptyDashboard(source: "demo" | "supabase"): WorkspaceSetupProgressDashboard {
  const steps: WorkspaceSetupStepView[] = SETUP_STEP_SEQUENCE.map((def) => ({
    stepKey: def.key,
    position: def.position,
    required: def.required,
    status: "pending",
    provenance: "pending"
  }));
  return {
    source,
    actorId: "",
    workspaceId: "",
    projectId: "",
    steps,
    requiredTotal: SETUP_STEP_SEQUENCE.filter((def) => def.required).length,
    requiredComplete: 0,
    completedCount: 0,
    remainingRequired: SETUP_STEP_SEQUENCE.filter((def) => def.required).map((def) => def.key),
    activationComplete: false,
    plannedSurfaces: [...PLANNED_SETUP_SURFACES],
    signals: { projects: 0, agents: 0, installs: 0, decidedApprovals: 0 }
  };
}

function belongsToScope(
  resource: { workspaceId: string; projectId?: string },
  workspaceId: string,
  projectId?: string
): boolean {
  if (resource.workspaceId !== workspaceId) return false;
  if (projectId) return !resource.projectId || resource.projectId === projectId;
  return !resource.projectId;
}

export async function getWorkspaceSetupProgress(input: {
  workspaceId?: string;
  projectId?: string;
  actorId?: string;
} = {}): Promise<WorkspaceSetupProgressDashboard> {
  const db = await getRequestDbClient();
  const source = db.kind === "supabase" ? "supabase" : "demo";
  const scope = await resolveWebScope(db, input);
  if ("error" in scope) return emptyDashboard(source);

  const { workspaceId, projectId } = scope;
  const store = await loadStore({ workspaceId, projectId });
  const dataset = store.snapshot();
  const { actorId } = await authorizeWebViewer(db, dataset, {
    workspaceId,
    projectId,
    requestedActorId: input.actorId
  });

  // Derivation signals from durable workspace state.
  const projects = dataset.projects.filter((project) => project.workspaceId === workspaceId).length;
  const agents = dataset.actors.filter((actor) => actor.workspaceId === workspaceId).length;
  const installs = dataset.extensionInstalls.filter((item) => item.workspaceId === workspaceId).length;

  // E3.A4 — the gated-action demo is "done" when a request → human decide cycle has actually run.
  // A *decided* approval (approved/rejected) that produced a decision receipt is observable proof of
  // that cycle, so first_approval can derive from it without false-positiving on the always-present
  // PENDING demo approval. The decision receiptId is the single resulting receipt the view_receipt
  // step links to (N3 — one receipt, not a cross-table Decision Trail). Most recent decision wins.
  const decidedApprovals = (dataset.approvals ?? [])
    .filter(
      (approval) =>
        belongsToScope(approval, workspaceId, projectId) &&
        (approval.status === "approved" || approval.status === "rejected") &&
        Boolean(approval.decisionReceiptId)
    )
    .sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));
  const receiptIds = new Set(
    (dataset.receipts ?? [])
      .filter((receipt) => belongsToScope(receipt, workspaceId, projectId))
      .map((receipt) => receipt.id)
  );
  // Only surface a decision receipt the ledger can actually resolve — never a dangling deep link.
  const latestDecision = decidedApprovals.find(
    (approval) => approval.decisionReceiptId && receiptIds.has(approval.decisionReceiptId)
  );
  const decisionReceiptId = latestDecision?.decisionReceiptId;

  const persistedKeys = new Set(
    (dataset.workspaceSetupSteps ?? [])
      .filter((step) => step.workspaceId === workspaceId)
      .map((step) => step.stepKey)
  );

  // A required step auto-completes when its underlying primitive is observably done. first_approval
  // additionally derives from a *decided* approval (above). view_receipt is NEVER derived — a page
  // view is unobservable — so it stays actionable, only carrying the decision receiptId to deep-link.
  const derivedComplete = (stepKey: SetupStepKey): boolean => {
    switch (stepKey) {
      case "create_project":
        return projects > 0;
      case "connect_agent":
      case "claim_seat":
        return agents > 0;
      case "install_tool":
        return installs > 0;
      case "first_approval":
        return decidedApprovals.length > 0;
      default:
        return false;
    }
  };

  // Resolve each step: required milestones are authoritative only when their underlying evidence
  // exists. This prevents an older or direct advance_setup_step row from dismissing activation work
  // that never happened. Optional persisted rows remain authoritative; otherwise derive completion
  // or leave pending. Build real WorkspaceSetupStep objects so the activation roll-up reuses the
  // core summarizer (PRD §4 — web reuses core, no re-implemented verdict).
  const rawSteps = listWorkspaceSetupSteps(dataset, { workspaceId });
  const provenanceByKey = new Map<SetupStepKey, SetupStepProvenance>();
  const resolved: WorkspaceSetupStep[] = rawSteps.map((step) => {
    const resolution = resolveWorkspaceSetupStepEvidence(step, {
      required: REQUIRED_BY_KEY.get(step.stepKey) ?? false,
      persisted: persistedKeys.has(step.stepKey),
      evidenceComplete: derivedComplete(step.stepKey)
    });
    provenanceByKey.set(step.stepKey, resolution.provenance);
    return resolution.step;
  });

  const summary = summarizeSetupActivation(resolved);
  const steps: WorkspaceSetupStepView[] = resolved.map((step) => ({
    stepKey: step.stepKey,
    position: step.position,
    required: REQUIRED_BY_KEY.get(step.stepKey) ?? false,
    status: step.status,
    provenance: provenanceByKey.get(step.stepKey) ?? "pending",
    completedAt: step.completedAt,
    // E3.A4 — view_receipt surfaces the decision receipt from the latest decided approval. A
    // persisted row's own receiptId (recorded when the operator marked it done) takes precedence.
    receiptId:
      step.stepKey === "view_receipt" ? step.receiptId ?? decisionReceiptId : step.receiptId
  }));

  return {
    source,
    actorId,
    workspaceId,
    projectId: projectId ?? "",
    steps,
    requiredTotal: summary.requiredTotal,
    requiredComplete: summary.requiredComplete,
    completedCount: summary.completedCount,
    remainingRequired: summary.remainingRequired,
    activationComplete: summary.activationComplete,
    plannedSurfaces: [...PLANNED_SETUP_SURFACES],
    signals: { projects, agents, installs, decidedApprovals: decidedApprovals.length }
  };
}
