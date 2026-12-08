import {
  applyJanitorPlanOnStore,
  assertJanitorApplySeatOnStore,
  COLD_TIER_DROP_TOOL,
  coldTierDropInputHash,
  computeLifecycleHealth,
  createSupabaseRuntimeClient,
  createSupabaseStorageColdTierAdapter,
  createLifecycleHold,
  ColdTierObjectStoreRestoreTarget,
  DEFAULT_COLD_TIER_BUCKET,
  inspectDataLifecycleRegistry,
  inspectColdEvidenceCoverageOnStore,
  lifecycleExecutionRuntimeFromStore,
  listColdTierManifests,
  planJanitorOnStore,
  restoreColdEvidencePartitionOnStore,
  readColdEvidenceOnStore,
  sealColdEvidencePartitionFromStore,
  releaseLifecycleHold,
  summarizeLifecycleStatus,
  type BenchSpanRetentionMode,
  type BenchPurgeMode,
  type ColdTierObjectStore,
  type ColdTierRestoreTarget,
  type HubStore,
  type UUID
} from "@serai/core";
import { assertSurface } from "../cli-validators.js";

const CLI_SYSTEM_MAINTENANCE_ERROR =
  "System-global lifecycle maintenance is not supported by `hub janitor` because CLI environment variables are caller-controlled. Use the server-hosted MCP lifecycle tools with systemMaintenance=true.";

const CLI_COLD_DROP_APPLY_ERROR =
  "janitor drop --apply is not supported by the CLI because CLI environment variables are caller-controlled. Use the server-hosted MCP tool hub_lifecycle_drop_hot_partition.";

/**
 * The only nested verbs that reach `planJanitorOnStore`, which is where core reads the
 * raw-bench posture AND the retention/expiry windows. Everything else either consumes a
 * plan that already froze them (`apply`), or never plans at all (`inspect`, `status`, `seal`,
 * `restore`, `drop`, `hold-create`, `hold-release`).
 */
const BENCH_PURGE_PLANNING_VERBS = new Set(["plan", "run"]);

/**
 * A33-b. Every other flag `planJanitorOnStore` is the SOLE reader of. Same class as
 * `--benchPurge`: `--benchDays`/`--eventDays` MOVE a destructive scope (the cutoffs decide which
 * rows the plan proposes to delete) and `--expiresInMinutes` moves the window a frozen plan may
 * still be applied in. Accepted-and-dropped, each one reads to the operator like an honored
 * request — which is exactly the footgun A33 closed for the posture flag.
 *
 * `--idempotencyKey` is deliberately NOT in this set, even though the plan path reads it too:
 * "planning-only" is a claim about the flag having no other reader, and the replay key has two.
 * `janitor cost-snapshot` seeds its whole snapshot batch from it
 * (`handlers/lifecycle-cost-snapshot.ts` `batchSeed` -> `batchId` -> `captureId` -> every
 * per-page governed-invoke key), and the janitor verbs classified as durable writes (`plan`,
 * `run`, `cost-snapshot`; `cli-problem.ts`) read it at the dispatch boundary (`index.ts` forwards
 * it into `executeWithHonestWrites`, which turns it into `safeToRetry: true` and the printed remedy
 * `retryWith: "--idempotencyKey <k>"`). Refusing it here would break the exact command a failed
 * durable write just told the operator to re-run. The other writing verbs (`apply`, `seal`,
 * `restore`, `hold-create`, `hold-release`) still accept the key and do not read it.
 */
const PLANNING_ONLY_FLAGS: ReadonlyArray<{ key: string; spelling: string }> = [
  { key: "benchSpanRetention", spelling: "--benchSpanRetention" },
  { key: "benchDays", spelling: "--benchDays" },
  { key: "eventDays", spelling: "--eventDays" },
  { key: "expiresInMinutes", spelling: "--expiresInMinutes" }
];

const BENCH_PURGE_APPLY_ERROR =
  "--benchPurge is not accepted by `hub janitor apply`. Apply executes the frozen plan named by --planId/--planHash, and that plan already sealed its raw-bench posture into its request fingerprint, item metadata, and blocked candidate set — honoring a second posture here would execute a purge scope the reviewed plan never showed. Re-run `hub janitor plan --benchPurge <mode>` and apply the plan id it returns.";

/**
 * `--benchPurge` widens or narrows a DESTRUCTIVE scope, so it must never be accepted and
 * dropped on the floor. Verbs that plan honor it; every other verb rejects it by name and
 * points at the verb that does read it.
 */
export function benchPurgeUnsupportedError(verb: string): string {
  if (verb === "apply") return BENCH_PURGE_APPLY_ERROR;
  return `--benchPurge is not accepted by \`hub janitor ${verb}\`; only \`hub janitor plan\` and \`hub janitor run\` read the raw-bench posture. Drop the flag, or set the posture on the plan step.`;
}

/**
 * The A33-b twin of `benchPurgeUnsupportedError`. `apply` gets the same plan-identity explanation
 * the posture flag gets: the reviewed plan already froze these values into its request fingerprint,
 * so honoring a second value at apply would execute a scope the plan never showed.
 */
export function planningOnlyFlagUnsupportedError(spelling: string, verb: string): string {
  if (verb === "apply") {
    return `${spelling} is not accepted by \`hub janitor apply\`. Apply executes the frozen plan named by --planId/--planHash, and that plan already sealed its retention cutoffs and expiry window into its request fingerprint and item set — honoring a second value here would execute a scope the reviewed plan never showed. Re-run \`hub janitor plan ${spelling} <value>\` and apply the plan id it returns.`;
  }
  return `${spelling} is not accepted by \`hub janitor ${verb}\`; only \`hub janitor plan\` and \`hub janitor run\` read it. Drop the flag, or set it on the plan step by re-running \`hub janitor plan ${spelling} <value>\`.`;
}

/**
 * Refuse every planning-only flag a non-planning verb would silently drop. Exported because
 * `janitor cost-snapshot` is intercepted by the dispatcher before this handler ever runs, and a
 * flag dropped there is just as silent as one dropped here.
 */
export function assertJanitorPlanningOnlyFlags(flags: Record<string, unknown>, verb: string): void {
  if (BENCH_PURGE_PLANNING_VERBS.has(verb)) return;
  for (const { key, spelling } of PLANNING_ONLY_FLAGS) {
    if (flags[key] !== undefined) throw new Error(planningOnlyFlagUnsupportedError(spelling, verb));
  }
}

export interface JanitorCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  argv?: string[];
  coldTierObjectStore?: ColdTierObjectStore;
  coldTierRestoreTargetFactory?: (targetId: string) => ColdTierRestoreTarget;
}

/**
 * Operator kill-switch for the raw-bench compaction step, forwarded verbatim.
 *
 * Deliberately not validated, defaulted, or lower-cased here: core owns the legal set and
 * throws `benchPurge must be "coverage-gated" or "blocked"; got <x>.` on anything else. A
 * local allowlist would either swallow a typo into the safe posture — hiding an operator who
 * asked for something and did not get it — or fork ownership of the default from core.
 */
function benchPurgeFlag(value: unknown): BenchPurgeMode | undefined {
  if (value === undefined) return undefined;
  return String(value) as BenchPurgeMode;
}

/** Forward the manual retention-valve posture verbatim; core remains the validation authority. */
function benchSpanRetentionFlag(value: unknown): BenchSpanRetentionMode | undefined {
  if (value === undefined) return undefined;
  return String(value) as BenchSpanRetentionMode;
}

function optionalInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer; zero-day retention is not permitted.`);
  }
  return parsed;
}

function optionalReadInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive safe integer.`);
  return parsed;
}

export async function handleJanitorCommand(input: JanitorCommandInput): Promise<Record<string, unknown>> {
  const nestedVerb = input.command === "janitor" ? input.argv?.[1] : "plan";
  if (!nestedVerb || !["run", "inspect", "plan", "apply", "status", "evidence", "read", "seal", "restore", "drop", "hold-create", "hold-release"].includes(nestedVerb)) {
    throw new Error("hub janitor requires inspect, plan, apply, status, evidence, read, seal, restore, drop, hold-create, hold-release, cost-snapshot, or run.");
  }
  if (!input.actorId) throw new Error("janitor run requires an actor.");
  if (input.flags.apply === true && input.flags.dryRun === true) {
    throw new Error("janitor run accepts either --dryRun or --apply, not both.");
  }
  if (input.flags.global === true && ["plan", "apply", "run"].includes(nestedVerb)) {
    throw new Error(CLI_SYSTEM_MAINTENANCE_ERROR);
  }
  if (nestedVerb === "drop" && input.flags.apply === true) {
    throw new Error(CLI_COLD_DROP_APPLY_ERROR);
  }
  if (input.flags.benchPurge !== undefined && !BENCH_PURGE_PLANNING_VERBS.has(nestedVerb)) {
    throw new Error(benchPurgeUnsupportedError(nestedVerb));
  }
  // A33-b, deliberately AFTER the posture gate so the pre-existing --benchPurge message still wins
  // when an operator passes both.
  assertJanitorPlanningOnlyFlags(input.flags, nestedVerb);

  if (nestedVerb === "inspect") {
    return { command: "janitor:inspect", ...inspectDataLifecycleRegistry() };
  }
  if (nestedVerb === "status") {
    const snapshot = input.runtimeStore.snapshot();
    const scope = { workspaceId: input.workspaceId, projectId: input.projectId };
    const health = computeLifecycleHealth(snapshot, scope, {
      executionRuntime: lifecycleExecutionRuntimeFromStore(input.runtimeStore),
      workflowTaskScanWindowSource: input.runtimeStore
    });
    return {
      command: "janitor:status",
      ...summarizeLifecycleStatus(snapshot, scope),
      readout: health.executionReadout
    };
  }
  if (nestedVerb === "evidence") {
    return {
      command: "janitor:evidence",
      ...await inspectColdEvidenceCoverageOnStore(input.runtimeStore, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        manifestId: typeof input.flags.manifestId === "string" ? input.flags.manifestId : undefined,
        receiptId: typeof input.flags.receiptId === "string" ? input.flags.receiptId : undefined,
        limit: optionalReadInteger(input.flags.limit, "--limit")
      })
    };
  }
  if (nestedVerb === "read") {
    const manifestId = typeof input.flags.manifestId === "string" ? input.flags.manifestId : undefined;
    if (!manifestId) throw new Error("janitor read requires --manifestId.");
    // SQLite authority fences hosted clients. An explicitly supplied adapter may read an offline
    // archive, but a missing hosted client must remain unavailable, never a successful empty read.
    let objectStore = input.coldTierObjectStore;
    if (!objectStore && input.runtimeStore.capabilities.backendKind !== "sqlite") {
      try {
        objectStore = createSupabaseStorageColdTierAdapter(
          createSupabaseRuntimeClient(),
          typeof input.flags.coldBucket === "string"
            ? input.flags.coldBucket
            : process.env.SERAI_COLD_TIER_BUCKET ?? DEFAULT_COLD_TIER_BUCKET
        );
      } catch {
        // The read API represents unavailable object access explicitly without exposing config.
      }
    }
    return {
      command: "janitor:read",
      ...await readColdEvidenceOnStore(input.runtimeStore, objectStore, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        manifestId,
        limit: optionalReadInteger(input.flags.limit, "--limit"),
        maxObjectBytes: optionalReadInteger(input.flags.coldMaxBytes, "--coldMaxBytes"),
        cursor: typeof input.flags.coldCursor === "string" ? input.flags.coldCursor : undefined,
        receiptId: typeof input.flags.receiptId === "string" ? input.flags.receiptId : undefined
      })
    };
  }
  if (nestedVerb === "apply") {
    const planId = typeof input.flags.planId === "string" ? input.flags.planId : undefined;
    const planHash = typeof input.flags.planHash === "string" ? input.flags.planHash : undefined;
    if (!planId || !planHash) throw new Error("janitor apply requires --planId and --planHash.");
    const result = await applyJanitorPlanOnStore(input.runtimeStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: typeof input.flags.surface === "string" ? assertSurface(input.flags.surface) : undefined,
      planId,
      planHash
    });
    return { command: "janitor:apply", ...result };
  }
  if (nestedVerb === "seal") {
    const registryId = typeof input.flags.registryId === "string" ? input.flags.registryId : undefined;
    const partitionKey = typeof input.flags.partitionKey === "string" ? input.flags.partitionKey : undefined;
    if (!registryId || !partitionKey) {
      throw new Error("janitor seal requires --registryId and --partitionKey.");
    }
    const objectStore = input.coldTierObjectStore ?? createSupabaseStorageColdTierAdapter(
      createSupabaseRuntimeClient(),
      typeof input.flags.coldBucket === "string"
        ? input.flags.coldBucket
        : process.env.SERAI_COLD_TIER_BUCKET ?? DEFAULT_COLD_TIER_BUCKET
    );
    const result = await sealColdEvidencePartitionFromStore(input.runtimeStore, objectStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: typeof input.flags.surface === "string" ? assertSurface(input.flags.surface) : "cli",
      registryId,
      partitionKey,
      schemaVersion: typeof input.flags.schemaVersion === "string" ? input.flags.schemaVersion : undefined
    });
    return { command: "janitor:seal", ...result };
  }
  if (nestedVerb === "restore") {
    const manifestId = typeof input.flags.manifestId === "string" ? input.flags.manifestId : undefined;
    if (!manifestId) throw new Error("janitor restore requires --manifestId.");
    const targetId = typeof input.flags.restoreTarget === "string"
      ? input.flags.restoreTarget
      : `isolated:verify:${manifestId}`;
    const objectStore = input.coldTierObjectStore ?? createSupabaseStorageColdTierAdapter(
      createSupabaseRuntimeClient(),
      typeof input.flags.coldBucket === "string"
        ? input.flags.coldBucket
        : process.env.SERAI_COLD_TIER_BUCKET ?? DEFAULT_COLD_TIER_BUCKET
    );
    const target = (input.coldTierRestoreTargetFactory ??
      ((id) => new ColdTierObjectStoreRestoreTarget(id, objectStore)))(targetId);
    const result = await restoreColdEvidencePartitionOnStore(
      input.runtimeStore,
      objectStore,
      target,
      {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: typeof input.flags.surface === "string" ? assertSurface(input.flags.surface) : "cli",
        manifestId
      }
    );
    return { command: "janitor:restore", ...result };
  }
  if (nestedVerb === "drop") {
    const manifestId = typeof input.flags.manifestId === "string" ? input.flags.manifestId : undefined;
    if (!manifestId) throw new Error("janitor drop requires --manifestId.");
    const manifest = listColdTierManifests(input.runtimeStore.snapshot(), {
      workspaceId: input.workspaceId,
      projectId: input.projectId
    }).find((candidate) => candidate.id === manifestId);
    // Fixed text: the failure envelope runs the message through the transient classifier, so an id such
    // as `manifest-503` must not decide the verdict. The id travels in `manifestId`.
    if (!manifest) {
      throw Object.assign(new Error("Cold-tier manifest was not found in scope."), {
        code: "cold_tier_manifest_not_found",
        manifestId
      });
    }
    const approvalInputHash = coldTierDropInputHash(manifest);
    return {
      command: "janitor:drop",
      mode: "approval-plan",
      toolName: COLD_TIER_DROP_TOOL,
      riskLevel: "destructive",
      manifestId,
      manifestHash: manifest.manifestHash,
      approvalInputHash,
      requirements: [
        "verified isolated restore",
        "no active lifecycle hold",
        "exact approved input hash",
        "server-hosted MCP system-maintenance authority",
        "hub_lifecycle_drop_hot_partition with apply=true"
      ]
    };
  }
  if (nestedVerb === "hold-create") {
    const reason = typeof input.flags.reason === "string" ? input.flags.reason : undefined;
    if (!reason) throw new Error("janitor hold-create requires --reason.");
    const result = createLifecycleHold(input.runtimeStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      registryId: typeof input.flags.registryId === "string" ? input.flags.registryId : undefined,
      candidateId: typeof input.flags.candidateId === "string" ? input.flags.candidateId : undefined,
      artifactPattern: typeof input.flags.artifactPattern === "string" ? input.flags.artifactPattern : undefined,
      reason,
      createdBy: input.actorId,
      expiresAt: typeof input.flags.expiresAt === "string" ? input.flags.expiresAt : undefined
    });
    return { command: "janitor:hold-create", ...result };
  }
  if (nestedVerb === "hold-release") {
    const holdId = typeof input.flags.holdId === "string" ? input.flags.holdId : undefined;
    const reason = typeof input.flags.reason === "string" ? input.flags.reason : undefined;
    if (!holdId || !reason) throw new Error("janitor hold-release requires --holdId and --reason.");
    const receipt = releaseLifecycleHold(input.runtimeStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      holdId,
      reason
    });
    return { command: "janitor:hold-release", holdId, receipt };
  }

  // `run --apply` plans and then applies. Core refuses a non-writing seat at apply, but by then
  // this command would already have persisted a plan, so check the same rule before planning.
  if (nestedVerb === "run" && input.flags.apply === true) {
    await assertJanitorApplySeatOnStore(input.runtimeStore, { workspaceId: input.workspaceId, actorId: input.actorId });
  }
  const planned = await planJanitorOnStore(input.runtimeStore, {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    actorId: input.actorId,
    surface: typeof input.flags.surface === "string" ? assertSurface(input.flags.surface) : undefined,
    authority: { kind: "tenant-lifecycle" },
    benchPurge: benchPurgeFlag(input.flags.benchPurge),
    benchSpanRetention: benchSpanRetentionFlag(input.flags.benchSpanRetention),
    benchRetentionDays: optionalInteger(input.flags.benchDays, "--benchDays"),
    eventRetentionDays: optionalInteger(input.flags.eventDays, "--eventDays"),
    expiresInMinutes: optionalInteger(input.flags.expiresInMinutes, "--expiresInMinutes"),
    idempotencyKey: typeof input.flags.idempotencyKey === "string" ? input.flags.idempotencyKey : undefined
  });

  if (nestedVerb === "run" && input.flags.apply === true) {
    const applied = await applyJanitorPlanOnStore(input.runtimeStore, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      actorId: input.actorId,
      surface: typeof input.flags.surface === "string" ? assertSurface(input.flags.surface) : undefined,
      planId: planned.plan.id,
      planHash: planned.plan.hash
    });
    return {
      command: "janitor:run",
      mode: "plan-and-apply",
      plan: planned.plan,
      planReceipt: planned.receipt,
      execution: applied.execution,
      executionReceipt: applied.receipt,
      existing: planned.existing && applied.existing
    };
  }
  return {
    command: nestedVerb === "run" ? "janitor:run" : "janitor:plan",
    mode: "plan",
    ...planned
  };
}
