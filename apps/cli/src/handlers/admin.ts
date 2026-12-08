import {
  buildVersionLedger,
  filterReadableResourceVersions,
  createProjectWithElevationOnStore,
  DEFAULT_TUNING,
  ensureCheckpointRollbackVersions,
  planCheckpointRollbackOnStore,
  renameProjectWithElevationOnStore,
  resolveWorkspaceTuning,
  type HubDataset,
  type HubStore,
  type UUID
} from "@serai/core";
import {
  assertResourceVersionOperation,
  assertSurface,
  assertVersionedResourceKind,
  parseOptionalListLimit,
  parseMaybeJson,
  parseResourceKinds
} from "../cli-validators.js";
import { hubCliLaunchMode, hubCliPackageVersion, inspectHubCliBundle, type HubCliLaunch } from "../bundle-info.js";
import { defaultRepoRoot } from "../onboard.js";
import { invalidateSessionStartMirrorForTuningChange } from "../runtime-store.js";

export interface AdminCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: readonly string[];
  invokeGovernedCliTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
}

export interface CliVersionInfo {
  cli: string;
  commit: string | null;
  builtAt: string | null;
  bundleSha256: string | null;
  launch: HubCliLaunch;
  node: string;
}

export function cliVersionOperationWasProvided(
  flags: Record<string, unknown>,
  argv: readonly string[] = []
): boolean {
  if (argv.length === 0) return flags.operation !== undefined;
  return argv.some((argument) => argument === "--operation" || argument.startsWith("--operation="));
}

export function isBareCliVersionRead(
  flags: Record<string, unknown>,
  argv: readonly string[] = []
): boolean {
  return !cliVersionOperationWasProvided(flags, argv) &&
    flags.resourceId === undefined &&
    flags.name === undefined &&
    flags.subject === undefined &&
    flags.content === undefined;
}

export const CLI_VERSION_WRITE_USAGE =
  "version write requires --operation <create|update|deprecate|archive|restore|delete> and a target via --resourceId <id>, --name <name>, or --subject <subject>.";

/**
 * Argument-shape check for a `hub version` WRITE. Runs in the CLI argument preflight (before any
 * store is selected) and again in the handler, so a missing target fails as invalid_arguments in
 * milliseconds instead of surfacing as a backend problem such as no_durable_backend.
 */
export function assertCliVersionWriteUsage(flags: Record<string, unknown>, argv: readonly string[] = []): void {
  const hasTarget = Boolean(flags.resourceId || flags.name || flags.subject);
  if (!cliVersionOperationWasProvided(flags, argv) || !hasTarget) throw new Error(CLI_VERSION_WRITE_USAGE);
}

export function buildCliVersionInfo(
  repoRoot: string = defaultRepoRoot(),
  artifactCliRoot?: string,
  env: NodeJS.ProcessEnv = process.env
): CliVersionInfo {
  const bundle = inspectHubCliBundle(repoRoot, artifactCliRoot, { provenanceOnly: true });
  const runtimeCommit = env.SERAI_COMMIT?.trim();
  return {
    cli: hubCliPackageVersion(),
    commit: (bundle.embeddedCommit ?? runtimeCommit) || null,
    builtAt: bundle.builtAt,
    bundleSha256: bundle.bundleSha256,
    launch: hubCliLaunchMode(),
    node: process.version
  };
}

export function renderCliVersionInfo(version: CliVersionInfo): string {
  return `cli=${version.cli} commit=${version.commit ?? "unknown"} builtAt=${version.builtAt ?? "unknown"} bundleSha256=${version.bundleSha256 ?? "unknown"} launch=${version.launch} node=${version.node}`;
}

function tuningKnobCountsByClass(tuning: typeof DEFAULT_TUNING): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const knob of Object.values(tuning.knobs)) {
    counts[knob.class] = (counts[knob.class] ?? 0) + 1;
  }
  return counts;
}

export async function handleAdminCommand(input: AdminCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId, argv, invokeGovernedCliTool } = input;

  if (command === "versions") {
    const resourceKind = flags.resourceKind ? assertVersionedResourceKind(String(flags.resourceKind)) : undefined;
    const resourceId = flags.resourceId ? String(flags.resourceId) : undefined;
    const limit = parseOptionalListLimit(flags.limit);
    const snapshot = runtimeStore.snapshot();
    const reader = { workspaceId, projectId, actorId };
    const historyKind = resourceId
      ? resourceKind ?? snapshot.resourceVersions.find((version) =>
        version.workspaceId === workspaceId &&
        (version.scope === "global" || version.projectId === projectId) &&
        version.resourceId === resourceId
      )?.resourceKind
      : undefined;
    const versions = resourceId && historyKind && runtimeStore.listResourceVersionHistory
      ? await runtimeStore.listResourceVersionHistory({ workspaceId, projectId, resourceKind: historyKind, resourceId, limit })
      : filterReadableResourceVersions(snapshot, reader, snapshot.resourceVersions)
        .filter((version) => version.workspaceId === workspaceId && (version.scope === "global" || version.projectId === projectId))
        .filter((version) => !resourceKind || version.resourceKind === resourceKind)
        .filter((version) => !resourceId || version.resourceId === resourceId)
        .slice(0, limit);
    // The service-role store bypasses row-level security, so audience is enforced here: a skill
    // version carries the skill's body, and a seat that cannot load the skill must not read it
    // (adr-skill-body-ledger-v0; `isResourceVersionReadableByActor`).
    // Unreadable heads must not consume the visible page's limit. Filter only the hydrated
    // snapshot; the single-resource history read above keeps its existing bounded query.
    // Overlay only the version rows: spreading the snapshot would read every hydrated collection,
    // outside this verb's declared hydration diet. Other collections resolve through the prototype.
    const readableSnapshot: HubDataset = Object.create(snapshot, {
      resourceVersions: { value: filterReadableResourceVersions(snapshot, reader, snapshot.resourceVersions), enumerable: true }
    });
    const ledger = buildVersionLedger(readableSnapshot, workspaceId, projectId, limit);
    return {
      ledger,
      versions: filterReadableResourceVersions(runtimeStore.snapshot(), reader, versions)
    };
  }

  if (command === "version") {
    if (isBareCliVersionRead(flags, argv)) return buildCliVersionInfo();

    assertCliVersionWriteUsage(flags, argv);
    return await invokeGovernedCliTool("hub.record_resource_version", {
      resourceKind: assertVersionedResourceKind(String(flags.resourceKind ?? "memory")),
      resourceId: flags.resourceId ? String(flags.resourceId) : undefined,
      resourceName: flags.name ? String(flags.name) : flags.subject ? String(flags.subject) : "agent resource",
      operation: assertResourceVersionOperation(String(flags.operation)),
      snapshot: {
        subject: flags.subject ? String(flags.subject) : undefined,
        content: parseMaybeJson(flags.content ? String(flags.content) : "{}")
      },
      changeSummary: flags.description ? String(flags.description) : "Agent recorded a resource version.",
      sourceReceiptIds: flags.sourceReceipt ? String(flags.sourceReceipt).split(",").map((item) => item.trim()).filter(Boolean) : []
    });
  }

  if (command === "checkpoint") {
    return runtimeStore.createFeatureCheckpoint({
      dataset: runtimeStore.snapshot(),
      workspaceId,
      projectId,
      actorId,
      name: flags.name ? String(flags.name) : "Agent checkpoint",
      description: flags.description ? String(flags.description) : undefined,
      resourceKinds: parseResourceKinds(flags.resourceKind),
      sourceReceiptIds: flags.sourceReceipt ? String(flags.sourceReceipt).split(",").map((item) => item.trim()).filter(Boolean) : []
    });
  }

  if (command === "rollback-plan") {
    if (!flags.checkpointId) throw new Error("rollback-plan requires --checkpointId.");
    await ensureCheckpointRollbackVersions(runtimeStore, {
      workspaceId,
      projectId,
      checkpointId: String(flags.checkpointId)
    });
    return planCheckpointRollbackOnStore(runtimeStore, {
      workspaceId,
      projectId,
      actorId,
      checkpointId: String(flags.checkpointId)
    });
  }

  if (command === "tuning" || command === "tuning:show") {
    const tuning = await resolveWorkspaceTuning(runtimeStore, workspaceId);
    const active = await runtimeStore.getActiveWorkspaceTuningOverride(workspaceId);
    return {
      tuningVersion: tuning.tuningVersion,
      activeRevision: active ? {
        id: active.id,
        revision: active.revision,
        activatedAt: active.activatedAt,
        approvalId: active.approvalId,
        resourceVersionId: active.resourceVersionId
      } : null,
      knobCountsByClass: tuningKnobCountsByClass(tuning),
      knobCount: Object.keys(tuning.knobs).length,
      knobs: tuning.knobs
    };
  }

  if (command === "tuning:propose") {
    const rawValues = flags.values ? String(flags.values) : flags.input ? String(flags.input) : "";
    if (!rawValues) throw new Error("tuning propose requires --values '<json>'.");
    const values = parseMaybeJson(rawValues);
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw new Error("tuning propose --values must be a JSON object.");
    }
    const result = await runtimeStore.proposeWorkspaceTuningOverride({
      workspaceId,
      projectId,
      actorId,
      surface: assertSurface(String(flags.surface)),
      sessionId: flags.session ? String(flags.session) : undefined,
      values: values as Record<string, unknown>,
      reason: flags.reason ? String(flags.reason) : undefined
    });
    return {
      ...result,
      approverView: {
        approvalId: result.approval.id,
        reason: result.approval.reason,
        governanceMarker: result.override.governanceKnobs && result.override.governanceKnobs.length > 0
          ? "GOVERNANCE_TUNING_OVERRIDE"
          : null,
        governanceKnobs: result.override.governanceKnobs ?? [],
        values: result.override.values
      }
    };
  }

  if (command === "tuning:activate") {
    const revisionId = flags.revisionId ? String(flags.revisionId) : flags.resourceId ? String(flags.resourceId) : "";
    const approvalId = flags.approvalId ? String(flags.approvalId) : flags.approval ? String(flags.approval) : "";
    if (!revisionId) throw new Error("tuning activate requires --revisionId <id>.");
    if (!approvalId) throw new Error("tuning activate requires --approvalId <id>.");
    const activation = await runtimeStore.activateWorkspaceTuningOverride({
      workspaceId,
      projectId,
      actorId,
      revisionId,
      approvalId,
      sessionId: flags.session ? String(flags.session) : undefined
    });
    let mirrorInvalidated = false;
    try {
      mirrorInvalidated = invalidateSessionStartMirrorForTuningChange(workspaceId);
    } catch {
      // Activation is durable regardless; a surviving warm mirror only ranks
      // stale until the next sync tick, and the field below reports it.
    }
    return { ...activation, mirrorInvalidated };
  }

  if (command === "tuning:revisions") {
    const limitProvided = argv.some((arg) => arg === "--limit" || arg.startsWith("--limit="));
    return {
      overrides: await runtimeStore.listWorkspaceTuningOverrides({
        workspaceId,
        projectId,
        limit: limitProvided ? Number(flags.limit) : undefined
      })
    };
  }

  if (command === "projects") {
    return {
      projects: runtimeStore.snapshot().projects.filter((item) => item.workspaceId === workspaceId)
    };
  }

  if (command === "create-project") {
    // Elevated owner-level op: requires a live grant carrying project.create for the acting
    // agent. The new project is owned by the workspace owner (never the agent).
    if (!flags.name) throw new Error("create-project requires --name.");
    return createProjectWithElevationOnStore(runtimeStore, {
      workspaceId,
      actorId,
      name: String(flags.name),
      slug: flags.slug ? String(flags.slug) : undefined
    });
  }

  if (command === "rename-project") {
    // Elevated owner-level op: requires a live grant carrying project.rename. Renames the
    // in-scope project (--project); id and slug stay stable, only the display name changes.
    if (!flags.name) throw new Error("rename-project requires --name.");
    if (!projectId) throw new Error("rename-project requires --project (the project to rename).");
    return renameProjectWithElevationOnStore(runtimeStore, {
      workspaceId,
      actorId,
      projectId,
      name: String(flags.name)
    });
  }

  throw new Error(`Unsupported admin command: ${command}`);
}
