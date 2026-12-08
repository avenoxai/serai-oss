import {
  readCandidateManifest,
  type ValidatedCandidateManifest
} from "@serai/bench";
import {
  createReceipt,
  resolveActorAccess,
  sha256,
  type HubStore,
  type ResourceVersionRecord,
  type ToolCallReceipt,
  type UUID,
  type WorkspaceTuningOverrideRecord
} from "@serai/core";

import {
  L2_BENCH_SCOPES,
  l2BenchActorId,
  l2BenchWorkspaceId,
  seedL2Workspace
} from "../bench/l2-seed.js";

export interface BenchCandidateCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  actorId: UUID;
  flushRuntimeStore: () => Promise<void>;
}

export interface BenchCandidateStageResult {
  command: "bench-stage-candidate";
  cycleId: string;
  manifestId: string;
  manifestHash: string;
  idempotencyKey: string;
  candidateWorkspaceId: string;
  idempotent: boolean;
  override: WorkspaceTuningOverrideRecord;
  version: ResourceVersionRecord;
  superseded: WorkspaceTuningOverrideRecord[];
  receipt: ToolCallReceipt;
}

const CYCLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_TARGET_FLAGS = [
  "candidateWorkspace",
  "candidateWorkspaceId",
  "incumbentWorkspace",
  "targetWorkspace",
  "targetWorkspaceId"
] as const;

export function assertBenchmarkWriteAccess(input: {
  runtimeStore: HubStore;
  workspaceId: UUID;
  actorId: UUID;
  command: string;
}): void {
  const access = resolveActorAccess(input.runtimeStore.snapshot(), input.workspaceId, input.actorId);
  if (!access.permissions.includes("write")) {
    throw new Error(`Actor ${input.actorId} requires write permission to execute ${input.command}.`);
  }
}

function requiredFlag(flags: Record<string, unknown>, name: string): string {
  const value = flags[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`bench-stage-candidate requires --${name}.`);
  }
  return value.trim();
}

export function candidateStageIdempotencyKey(cycleId: string, manifestHash: string): string {
  return `${cycleId}:${manifestHash}`;
}

function candidateStageReason(cycleId: string, manifestHash: string): string {
  return `bench-stage-candidate cycle=${cycleId} manifest=${manifestHash}`;
}

function appendCandidateStageReceipt(input: {
  store: HubStore;
  cycleId: string;
  manifest: ValidatedCandidateManifest;
  override: WorkspaceTuningOverrideRecord;
  version: ResourceVersionRecord;
  superseded: readonly WorkspaceTuningOverrideRecord[];
}): ToolCallReceipt {
  const idempotencyKey = candidateStageIdempotencyKey(input.cycleId, input.manifest.manifestHash);
  return input.store.appendReceipt(createReceipt({
    workspaceId: l2BenchWorkspaceId("hub-candidate"),
    actorId: l2BenchActorId("hub-candidate"),
    toolName: "hub_bench_stage_candidate",
    riskLevel: "write",
    status: "executed",
    idempotencyKey,
    input: {
      cycleId: input.cycleId,
      manifestId: input.manifest.id,
      manifestHash: input.manifest.manifestHash,
      values: input.manifest.values
    },
    outputHash: sha256({
      overrideId: input.override.id,
      revision: input.override.revision,
      status: input.override.status,
      resourceVersionId: input.version.id
    }),
    metadata: {
      cycleId: input.cycleId,
      manifestId: input.manifest.id,
      manifestHash: input.manifest.manifestHash,
      overrideId: input.override.id,
      revision: input.override.revision,
      resourceVersionId: input.version.id,
      activationReceiptId: input.override.activationReceiptId,
      supersededIds: input.superseded.map((record) => record.id),
      benchOnly: true
    }
  }));
}

async function existingVersion(store: HubStore, override: WorkspaceTuningOverrideRecord): Promise<ResourceVersionRecord> {
  const local = override.resourceVersionId
    ? store.snapshot().resourceVersions.find((candidate) => candidate.id === override.resourceVersionId)
    : undefined;
  const loaded = !local && override.resourceVersionId && store.ensureResourceVersionsLoaded
    ? (await store.ensureResourceVersionsLoaded([override.resourceVersionId]))[0]
    : undefined;
  const version = local ?? loaded;
  if (!version) {
    throw new Error(`Staged candidate override ${override.id} has no resource version; retry cannot claim success.`);
  }
  return version;
}

function existingSuperseded(store: HubStore, override: WorkspaceTuningOverrideRecord): WorkspaceTuningOverrideRecord[] {
  return store.snapshot().workspaceTuningOverrides.filter((record) => record.supersededById === override.id);
}

async function ensureCandidateBenchScope(input: BenchCandidateCommandInput): Promise<void> {
  const operatorWorkspace = input.runtimeStore.snapshot().workspaces.find(
    (workspace) => workspace.id === input.workspaceId || workspace.slug === input.workspaceId
  );
  if (!operatorWorkspace) {
    throw new Error(`bench-stage-candidate cannot resolve the bound operator workspace ${input.workspaceId}.`);
  }
  const scope = L2_BENCH_SCOPES["hub-candidate"];
  await seedL2Workspace(input.runtimeStore, {
    workspaceId: l2BenchWorkspaceId("hub-candidate"),
    slug: scope.slug,
    name: scope.name,
    ownerId: operatorWorkspace.ownerId,
    actorId: l2BenchActorId("hub-candidate"),
    tasks: [],
    now: new Date().toISOString()
  });
  // Supabase must durably see the fixed bench workspace + actor before the
  // tuning repository resolves their foreign keys. In-memory/JSONL flushes are
  // harmless and keep the handler contract backend-neutral.
  await input.flushRuntimeStore();
}

export async function handleBenchCandidateCommand(
  input: BenchCandidateCommandInput
): Promise<BenchCandidateStageResult> {
  assertBenchmarkWriteAccess({
    runtimeStore: input.runtimeStore,
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    command: "bench-stage-candidate"
  });
  const attemptedTarget = FORBIDDEN_TARGET_FLAGS.find((name) => input.flags[name] !== undefined);
  if (attemptedTarget) {
    throw new Error(
      `bench-stage-candidate has no --${attemptedTarget} option; target scope is fixed to l2BenchWorkspaceId(\"hub-candidate\").`
    );
  }
  const manifestPath = requiredFlag(input.flags, "manifest");
  const cycleId = requiredFlag(input.flags, "cycleId");
  if (!CYCLE_ID_RE.test(cycleId)) {
    throw new Error("bench-stage-candidate --cycleId must be 1-128 safe identifier characters.");
  }
  const manifest = readCandidateManifest(manifestPath);
  const candidateWorkspaceId = l2BenchWorkspaceId("hub-candidate");
  const candidateActorId = l2BenchActorId("hub-candidate");
  const idempotencyKey = candidateStageIdempotencyKey(cycleId, manifest.manifestHash);
  const reason = candidateStageReason(cycleId, manifest.manifestHash);

  await ensureCandidateBenchScope(input);
  const all = await input.runtimeStore.listWorkspaceTuningOverrides({
    workspaceId: candidateWorkspaceId,
    limit: 10_000
  });
  const prior = all.find((record) => record.reason === reason);
  if (prior && (prior.status === "active" || prior.status === "superseded")) {
    const version = await existingVersion(input.runtimeStore, prior);
    const superseded = existingSuperseded(input.runtimeStore, prior);
    const receipt = appendCandidateStageReceipt({
      store: input.runtimeStore,
      cycleId,
      manifest,
      override: prior,
      version,
      superseded
    });
    await input.flushRuntimeStore();
    return {
      command: "bench-stage-candidate",
      cycleId,
      manifestId: manifest.id,
      manifestHash: manifest.manifestHash,
      idempotencyKey,
      candidateWorkspaceId,
      idempotent: true,
      override: prior,
      version,
      superseded,
      receipt
    };
  }
  if (prior && prior.status !== "proposed") {
    throw new Error(`Prior candidate stage ${idempotencyKey} is ${prior.status}; it cannot be replayed.`);
  }

  const proposal = prior
    ? {
        override: prior,
        approval: input.runtimeStore.snapshot().approvals.find((approval) => approval.id === prior.approvalId)
      }
    : await input.runtimeStore.proposeWorkspaceTuningOverride({
        workspaceId: candidateWorkspaceId,
        actorId: candidateActorId,
        surface: "codex",
        values: manifest.values,
        reason
      });
  if (!proposal.approval) {
    throw new Error(`Candidate proposal ${proposal.override.id} is missing approval state required by the existing activation seam.`);
  }
  if (proposal.approval.status === "pending") {
    input.runtimeStore.decideApproval({
      workspaceId: candidateWorkspaceId,
      actorId: candidateActorId,
      approvalId: proposal.approval.id,
      decision: "approved",
      ownerOverride: true,
      reason: `BENCH_ONLY_AUTOMATION ${idempotencyKey}; incumbent activation remains human-gated.`
    });
  } else if (proposal.approval.status !== "approved") {
    throw new Error(`Candidate proposal ${proposal.override.id} approval is ${proposal.approval.status}; it cannot be staged.`);
  }

  const activated = await input.runtimeStore.activateWorkspaceTuningOverride({
    workspaceId: candidateWorkspaceId,
    actorId: candidateActorId,
    revisionId: proposal.override.id,
    approvalId: proposal.approval.id
  });
  const receipt = appendCandidateStageReceipt({
    store: input.runtimeStore,
    cycleId,
    manifest,
    override: activated.override,
    version: activated.version,
    superseded: activated.superseded
  });
  await input.flushRuntimeStore();

  return {
    command: "bench-stage-candidate",
    cycleId,
    manifestId: manifest.id,
    manifestHash: manifest.manifestHash,
    idempotencyKey,
    candidateWorkspaceId,
    idempotent: Boolean(prior),
    override: activated.override,
    version: activated.version,
    superseded: activated.superseded,
    receipt
  };
}
