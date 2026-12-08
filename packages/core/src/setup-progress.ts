import { randomUUID } from "node:crypto";
import { createReceipt, sha256 } from "./receipt.js";
import type {
  HubDataset,
  SetupStepKey,
  SetupStepStatus,
  ToolCallReceipt,
  UUID,
  WorkspaceSetupStep
} from "./types.js";

/**
 * Operator first-run activation wizard — the pure domain layer (PRD operator-activation-loop
 * E3). The hub runs no LLM; this module just sequences the activation primitives the operator
 * (web) drives one-by-one and records where they are, so the wizard can resume across a reload.
 *
 * The 7-step ladder is a fixed, canonical sequence ({@link SETUP_STEP_SEQUENCE}). A workspace
 * does not need any rows to "have" 7 steps: {@link listWorkspaceSetupSteps} synthesizes the
 * ladder and overlays whatever the operator has actually completed/skipped (persisted rows).
 * Advancing a step ({@link advanceWorkspaceSetupStep}) mints a receipt and an upsert-by-step_key
 * record; the store persists it, so completion survives a refresh (E3.A5 — state lives in
 * workspace_setup_progress, never client memory).
 *
 * Required vs skippable (resolves PRD §10 Open Question Q4): the four steps that materially
 * activate a workspace — a project exists, an agent is connected, that agent is claimed to a
 * seat, and one safe starter tool is installed — are REQUIRED; the gated-action demo
 * (first_invoke → first_approval → view_receipt) is recommended but SKIPPABLE, so a solo
 * operator can finish activation without running the approval demo. The command-center
 * first-run gate stops routing into the wizard once every required step is complete.
 */

/** The receipt/tool name every setup-step advance is recorded under. */
export const SETUP_STEP_ADVANCE_TOOL = "hub_advance_setup_step";

export interface SetupStepDefinition {
  key: SetupStepKey;
  /** 1-based canonical order; mirrored onto each row's `position` for stable ordering. */
  position: number;
  /** Required steps gate "activation complete"; skippable steps never block the gate. */
  required: boolean;
}

/** The fixed first-run ladder. Order + required-ness is the single source of truth (E3.A1). */
export const SETUP_STEP_SEQUENCE: readonly SetupStepDefinition[] = [
  { key: "create_project", position: 1, required: true },
  { key: "connect_agent", position: 2, required: true },
  { key: "claim_seat", position: 3, required: true },
  { key: "install_tool", position: 4, required: true },
  { key: "first_invoke", position: 5, required: false },
  { key: "first_approval", position: 6, required: false },
  { key: "view_receipt", position: 7, required: false }
];

export const SETUP_STEP_KEYS: SetupStepKey[] = SETUP_STEP_SEQUENCE.map((step) => step.key);
export const SETUP_STEP_STATUSES: SetupStepStatus[] = ["pending", "complete", "skipped"];

export function isSetupStepKey(value: unknown): value is SetupStepKey {
  return typeof value === "string" && (SETUP_STEP_KEYS as string[]).includes(value);
}
export function isSetupStepStatus(value: unknown): value is SetupStepStatus {
  return typeof value === "string" && (SETUP_STEP_STATUSES as string[]).includes(value);
}

function definitionFor(stepKey: SetupStepKey): SetupStepDefinition {
  const def = SETUP_STEP_SEQUENCE.find((step) => step.key === stepKey);
  if (!def) {
    throw new Error(
      `Unknown setup step "${stepKey}". Expected one of: ${SETUP_STEP_KEYS.join(", ")}.`
    );
  }
  return def;
}

/**
 * A deterministic synthetic id for a not-yet-persisted (pending) step. Never random — a pending
 * row carries no durable state, so its id must be stable across reads (used as a React key and
 * to keep the synthesized ladder identical on every poll).
 */
function syntheticStepId(workspaceId: UUID, stepKey: SetupStepKey): UUID {
  return `setup_step:${workspaceId}:${stepKey}`;
}

/**
 * The 7-step ladder for a workspace, in canonical order: each persisted row overlaid onto its
 * synthesized default, every not-yet-reached step rendered as `pending`. A fresh workspace with
 * zero rows still returns all 7 (E3.A1); completed rows are read straight back from the dataset
 * so progress survives a reload (E3.A5).
 */
export function listWorkspaceSetupSteps(
  dataset: HubDataset,
  input: { workspaceId: UUID }
): WorkspaceSetupStep[] {
  const persisted = (dataset.workspaceSetupSteps ?? []).filter(
    (step) => step.workspaceId === input.workspaceId
  );
  const byKey = new Map(persisted.map((step) => [step.stepKey, step]));
  const workspace = dataset.workspaces.find((item) => item.id === input.workspaceId);
  const ownerId = workspace?.ownerId ?? "";

  return SETUP_STEP_SEQUENCE.map((def) => {
    const existing = byKey.get(def.key);
    if (existing) {
      // Trust the persisted status/timestamps; re-pin `position` to the canonical order so a
      // reordering of the ladder never depends on a stale denormalized column.
      return { ...existing, position: def.position };
    }
    const step: WorkspaceSetupStep = {
      id: syntheticStepId(input.workspaceId, def.key),
      workspaceId: input.workspaceId,
      scope: "global",
      ownerId,
      stepKey: def.key,
      position: def.position,
      status: "pending",
      createdAt: workspace?.createdAt ?? "",
      updatedAt: workspace?.createdAt ?? ""
    };
    return step;
  }).sort((left, right) => left.position - right.position);
}

export interface SetupActivationSummary {
  steps: WorkspaceSetupStep[];
  total: number;
  completedCount: number;
  skippedCount: number;
  requiredTotal: number;
  requiredComplete: number;
  /** Required steps not yet complete — empty ⇒ activation complete. Skipping never satisfies. */
  remainingRequired: SetupStepKey[];
  /** True once every required step is `complete`; the first-run gate stops routing here. */
  activationComplete: boolean;
}

/**
 * Roll the ladder up into an activation verdict. A required step is satisfied ONLY by
 * `complete` (a skip does not count); skippable steps never appear in `remainingRequired`.
 */
export function summarizeSetupActivation(steps: WorkspaceSetupStep[]): SetupActivationSummary {
  const requiredKeys = new Set(
    SETUP_STEP_SEQUENCE.filter((def) => def.required).map((def) => def.key)
  );
  const completed = new Set(
    steps.filter((step) => step.status === "complete").map((step) => step.stepKey)
  );
  const remainingRequired = SETUP_STEP_SEQUENCE.filter(
    (def) => def.required && !completed.has(def.key)
  ).map((def) => def.key);

  return {
    steps,
    total: steps.length,
    completedCount: steps.filter((step) => step.status === "complete").length,
    skippedCount: steps.filter((step) => step.status === "skipped").length,
    requiredTotal: requiredKeys.size,
    requiredComplete: requiredKeys.size - remainingRequired.length,
    remainingRequired,
    activationComplete: remainingRequired.length === 0
  };
}

export interface AdvanceWorkspaceSetupStepInput {
  dataset: HubDataset;
  workspaceId: UUID;
  /** Accepted from the envelope but ignored for scope — setup progress is always workspace-global. */
  projectId?: UUID;
  actorId: UUID;
  stepKey: SetupStepKey;
  /** Defaults to `complete`. A required step may not be `skipped`. */
  status?: SetupStepStatus;
  /** Links the receipt a step produced (e.g. first_approval's decision receipt for view_receipt). */
  receiptId?: UUID;
  now?: string;
}

export type AdvanceWorkspaceSetupStepStoreInput = Omit<AdvanceWorkspaceSetupStepInput, "dataset">;

/**
 * Advance one setup step. Upserts by (workspace, step_key) — preserving the row id + createdAt
 * on a re-advance — stamps `completedAt` when the step completes, and mints a receipt so the
 * advance rides the same governed ledger as every other web write. Returns the record + receipt;
 * the store layer persists both.
 */
export function advanceWorkspaceSetupStep(
  input: AdvanceWorkspaceSetupStepInput
): { record: WorkspaceSetupStep; receipt: ToolCallReceipt } {
  const def = definitionFor(input.stepKey);
  const status = input.status ?? "complete";
  if (!isSetupStepStatus(status)) {
    throw new Error(
      `Invalid setup step status "${String(status)}". Expected one of: ${SETUP_STEP_STATUSES.join(", ")}.`
    );
  }
  if (def.required && status === "skipped") {
    throw new Error(`Setup step "${def.key}" is required and cannot be skipped.`);
  }

  const now = input.now ?? new Date().toISOString();
  const existing = (input.dataset.workspaceSetupSteps ?? []).find(
    (step) => step.workspaceId === input.workspaceId && step.stepKey === input.stepKey
  );
  const actor = input.dataset.actors.find(
    (item) => item.workspaceId === input.workspaceId && item.id === input.actorId
  );
  const workspace = input.dataset.workspaces.find((item) => item.id === input.workspaceId);
  const ownerId = existing?.ownerId ?? actor?.ownerId ?? workspace?.ownerId ?? input.actorId;

  const record: WorkspaceSetupStep = {
    id: existing?.id ?? randomUUID(),
    workspaceId: input.workspaceId,
    scope: "global",
    ownerId,
    stepKey: def.key,
    position: def.position,
    status,
    // completedAt records WHEN the step was finished; a skip/pending leaves it cleared.
    completedAt: status === "complete" ? now : undefined,
    receiptId: input.receiptId ?? existing?.receiptId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };

  const receipt = createReceipt({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    toolName: SETUP_STEP_ADVANCE_TOOL,
    riskLevel: "write",
    status: "executed",
    outputHash: sha256(record),
    input: {
      stepKey: record.stepKey,
      status: record.status,
      receiptId: record.receiptId
    }
  });

  return { record, receipt };
}
