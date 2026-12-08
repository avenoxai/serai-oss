import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { HubStore } from "@serai/core";
import type { HermesHostCapabilityReport } from "../hermes-host-capabilities.js";
import { hermesHomeDir, hostFlowlyPathOptions, type HermesPathOptions } from "../skill-roots.js";
import type { HermesSkillHostTransition, HermesSkillHostTransitionResult } from "../hermes-skill-host.js";
import type {
  PlanHermesSkillPendingOutboxResult,
  PlanHermesSkillPendingTransitionsResult
} from "../hermes-skill-loop.js";

interface HermesPendingCommandInput {
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  projectRoot: string;
  flushRuntimeStore?: () => Promise<void>;
  executeTransition?: (transition: HermesSkillHostTransition) => Promise<HermesSkillHostTransitionResult>;
  /**
   * Capability-probe seam. Injected by tests so a temp-home fixture never spawns the real python
   * probe; production leaves it unset and the probe module is imported only when --drain runs
   * (A7 keeps the probe itself untouched — the drain READS its verdict).
   */
  inspectHostCapabilities?: (homeDir: string) => HermesHostCapabilityReport;
}

interface HermesBridgeDiagnostics {
  contractPath: string;
  contractPresent: boolean;
  contractReadable: boolean;
  runtimeAttestationConfigured: boolean;
  heartbeatConfigured: boolean;
  heartbeatInvokesPendingRecovery: boolean;
  installedPluginPath: string;
  installedPluginPresent: boolean;
  repositoryPluginPath: string;
  repositoryPluginPresent: boolean;
  installedPluginMatchesRepository?: boolean;
  recoveryHooks: readonly ["PostToolUse", "SessionStart"];
  warnings: string[];
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function boundedFileHash(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 2 * 1024 * 1024) return undefined;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function inspectHermesBridge(homeDir: string, projectRoot: string, options: HermesPathOptions = {}): HermesBridgeDiagnostics {
  const hermesHome = hermesHomeDir(homeDir, options);
  const contractPath = join(hermesHome, "serai.json");
  const installedPluginPath = join(hermesHome, "plugins", "serai-hermes", "serai_bridge.py");
  const repositoryPluginPath = join(projectRoot, "integrations", "hermes", "serai-hermes", "serai_bridge.py");
  let contract: Record<string, unknown> | undefined;
  if (existsSync(contractPath)) {
    try {
      const stats = lstatSync(contractPath);
      if (stats.isFile() && !stats.isSymbolicLink() && stats.size <= 1024 * 1024) {
        contract = object(JSON.parse(readFileSync(contractPath, "utf8")) as unknown);
      }
    } catch {
      contract = undefined;
    }
  }
  const hooks = object(contract?.hooks);
  const heartbeat = typeof hooks?.heartbeat === "string" ? hooks.heartbeat : "";
  const runtimeAttestationKey = contract?.runtimeAttestationKey;
  const runtimeAttestationConfigured = typeof runtimeAttestationKey === "string"
    && /^[0-9a-f]{64}$/.test(runtimeAttestationKey);
  const installedHash = boundedFileHash(installedPluginPath);
  const repositoryHash = boundedFileHash(repositoryPluginPath);
  const installedPluginMatchesRepository = installedHash && repositoryHash
    ? installedHash === repositoryHash
    : undefined;
  const warnings: string[] = [];
  if (!contract) warnings.push("Hermes Serai contract is missing or unreadable.");
  if (contract && !runtimeAttestationConfigured) {
    warnings.push("Hermes runtime attestation is not configured; refresh the Hermes surface before relying on lifecycle hooks.");
  }
  if (!installedHash) warnings.push("The installed serai-hermes bridge is missing or not a trusted regular file.");
  if (installedPluginMatchesRepository === false) {
    warnings.push("The installed serai-hermes bridge differs from this checkout; refresh the Hermes surface before relying on lifecycle hooks.");
  }
  if (heartbeat && !/hermes-pending|pending.*skill/i.test(heartbeat)) {
    warnings.push("The configured Hermes heartbeat does not invoke pending-skill recovery.");
  }
  return {
    contractPath,
    contractPresent: existsSync(contractPath),
    contractReadable: Boolean(contract),
    runtimeAttestationConfigured,
    heartbeatConfigured: Boolean(heartbeat),
    heartbeatInvokesPendingRecovery: /hermes-pending|pending.*skill/i.test(heartbeat),
    installedPluginPath,
    installedPluginPresent: Boolean(installedHash),
    repositoryPluginPath,
    repositoryPluginPresent: Boolean(repositoryHash),
    ...(installedPluginMatchesRepository === undefined ? {} : { installedPluginMatchesRepository }),
    recoveryHooks: ["PostToolUse", "SessionStart"],
    warnings
  };
}

function countLine(values: Record<string, number>): string {
  return Object.entries(values)
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${name}=${count}`)
    .join(" ") || "none";
}

function publicPlan(
  plan: PlanHermesSkillPendingOutboxResult,
  verbose: boolean
) {
  const { items, ...summary } = plan;
  return {
    ...summary,
    ...(verbose
      ? {
          items: items.map(({ pendingFingerprint: _fingerprint, ...item }) => item)
        }
      : {})
  };
}

function publicTransitionPlan(
  plan: PlanHermesSkillPendingTransitionsResult,
  verbose: boolean
) {
  const { items, ...summary } = plan;
  return {
    ...summary,
    ...(verbose
      ? {
          items: items.map(({
            pendingFingerprint: _pendingFingerprint,
            expectedContentHash: _expectedContentHash,
            sourceIngestReceiptId: _sourceIngestReceiptId,
            ...item
          }) => item)
        }
      : {})
  };
}

function hermesPendingApplyPlanHash(input: {
  root: string;
  workspaceId: string;
  projectId?: string;
  actorId: string;
  limit: number;
  recoveryEntries: Array<{ pendingId: string; pendingFingerprint: string }>;
  transitions: PlanHermesSkillPendingTransitionsResult["items"];
}): string {
  return createHash("sha256").update(JSON.stringify({
    contract: "hermes-pending-apply-plan.v1",
    root: input.root,
    scope: {
      workspaceId: input.workspaceId,
      projectId: input.projectId ?? null,
      actorId: input.actorId
    },
    limit: input.limit,
    recoveryEntries: input.recoveryEntries,
    transitions: input.transitions
  })).digest("hex");
}

export async function handleHermesPendingCommand(input: HermesPendingCommandInput): Promise<Record<string, unknown>> {
  const { flags, runtimeStore, workspaceId, projectId, actorId, projectRoot } = input;
  const apply = flags.apply === true;
  const drain = flags.drain === true;
  if (apply && drain) {
    throw new Error("hermes-pending accepts --apply or --drain, not both: ingest recovery and the outbox drain are separate passes with separate receipts.");
  }
  if (drain && flags.yes !== true) {
    throw new Error("hermes-pending --drain requires --yes after reviewing the read-only plan; it terminalizes Hermes pending records and writes the Hub materialization root.");
  }
  if (drain && !projectId) {
    throw new Error("hermes-pending --drain requires a project-bound repository because Hermes pending records do not carry scope.");
  }
  if (drain && !input.flushRuntimeStore) {
    throw new Error("hermes-pending --drain requires a durable store flush boundary; no records were drained.");
  }
  if (apply && flags.yes !== true) {
    throw new Error("hermes-pending --apply requires --yes after reviewing the read-only plan; no recovery was attempted.");
  }
  if (apply && !projectId) {
    throw new Error("hermes-pending --apply requires a project-bound repository because Hermes pending records do not carry scope.");
  }
  if (apply && !input.flushRuntimeStore) {
    throw new Error("hermes-pending --apply requires a durable store flush boundary; no recovery was attempted.");
  }
  const suppliedPlanHash = typeof flags.planHash === "string" ? flags.planHash.trim().toLowerCase() : "";
  if (apply && !/^[a-f0-9]{64}$/.test(suppliedPlanHash)) {
    throw new Error("hermes-pending --apply requires the --planHash printed by a fresh read-only inspection; no recovery was attempted.");
  }

  const homeDir = flags.homeDir ? String(flags.homeDir) : homedir();
  const { hermesHome } = hostFlowlyPathOptions(flags.homeDir);
  const requestedLimit = typeof flags.limit === "number" ? flags.limit : 16;
  const limit = Math.max(1, Math.min(requestedLimit, 100));
  const loop = await import("../hermes-skill-loop.js");
  const before = loop.planHermesSkillPendingOutboxOnStore(runtimeStore, {
    homeDir,
    hermesHome,
    workspaceId,
    projectId,
    actorId
  });
  const transitionPlan = loop.planHermesSkillPendingTransitionsOnStore(runtimeStore, {
    workspaceId,
    projectId
  });
  const bridge = inspectHermesBridge(homeDir, projectRoot, { hermesHome });
  const ready = before.items
    .filter((item) => item.verdict === "ready" && item.pendingFingerprint)
    .map((item) => ({ pendingId: item.pendingId, pendingFingerprint: item.pendingFingerprint! }));
  const selected = ready.slice(0, limit);
  const planHash = hermesPendingApplyPlanHash({
    root: before.root,
    workspaceId,
    projectId,
    actorId,
    limit,
    recoveryEntries: selected,
    transitions: transitionPlan.items
  });
  const applyCommand = `hub hermes-pending --apply --yes --limit ${limit} --planHash ${planHash}`;
  const drainCommand = `hub hermes-pending --drain --yes --limit ${limit}`;
  const drainReady = transitionPlan.verdicts.apply;
  const scopeWarning = "Hermes pending files are machine-local and carry no workspace/project id; apply assigns only plan-ready records to the displayed project scope.";

  if (!apply && !drain) {
    const humanLines = [
      "Hermes pending outbox INSPECT (read-only)",
      `scope: ${workspaceId}/${projectId ?? "global"}`,
      `root: ${before.root}`,
      `depth: drainable=${before.drainable} nondrainable=${before.nondrainable} scanned=${before.scanned}/${before.scanLimit} remaining=${before.remaining}`,
      `oldest: ${before.oldest ? `${before.oldest.ageDays}d (${before.oldest.source}, ${before.oldest.timestamp})` : "none"}`,
      `records: valid=${before.valid} malformed=${before.malformed} missing_created_at=${before.missingCreatedAt} bytes=${before.bytesScanned}`,
      `actions: ${countLine(before.actions)}`,
      `plan: ${countLine(before.verdicts)}`,
      `bridge: contract=${bridge.contractReadable ? "ok" : "missing/unreadable"} attestation=${bridge.runtimeAttestationConfigured ? "ok" : "missing"} plugin=${bridge.installedPluginMatchesRepository === false ? "stale" : bridge.installedPluginPresent ? "present" : "missing"} heartbeat_drain=${bridge.heartbeatInvokesPendingRecovery ? "yes" : "no"}`,
      `drain: approved=${drainReady} waiting=${transitionPlan.verdicts.waiting} invalid=${transitionPlan.verdicts.invalid} deferred_class=${(before.actions.write_file ?? 0) + (before.actions.remove_file ?? 0)}`,
      "why stuck: recovery existed only as bounded PostToolUse/SessionStart side effects; the heartbeat had no pending-skill drain and there was no explicit operator command.",
      "no files, receipts, candidates, events, or pending records were changed.",
      `next: ${applyCommand}`,
      `then: ${drainCommand}`
    ];
    return {
      command: "hermes-pending",
      mode: "inspect",
      readOnly: true,
      scope: { workspaceId, projectId, actorId, warning: scopeWarning },
      bridge,
      outbox: publicPlan(before, flags.verbose === true),
      transitions: publicTransitionPlan(transitionPlan, flags.verbose === true),
      recovery: {
        explicit: true,
        ready: ready.length,
        limit,
        planHash,
        requires: ["--apply", "--yes", "--planHash"],
        command: applyCommand,
        retrySemantics: "Deferred, conflicting, malformed, cross-scope, and changed-since-plan records remain in place and are not terminalized by this command."
      },
      drain: {
        ready: drainReady,
        waiting: transitionPlan.verdicts.waiting,
        limit,
        requires: ["--drain", "--yes"],
        command: drainCommand,
        semantics: "Drain applies only records whose Hub skill a human already activated; it never activates a candidate, never retries the deferred support-file class, and never edits Hermes configuration."
      },
      humanLines
    };
  }

  if (drain) {
    const hostCapabilities = input.inspectHostCapabilities
      ? input.inspectHostCapabilities(homeDir)
      : (await import("../hermes-host-capabilities.js")).inspectHermesHostCapabilities(homeDir, undefined, { hermesHome });
    const result = await loop.drainHermesSkillPendingOutboxOnStore(runtimeStore, {
      homeDir,
      hermesHome,
      workspaceId,
      projectId,
      actorId,
      limit,
      hostCapabilities,
      flushBeforeExecute: input.flushRuntimeStore,
      executeTransition: input.executeTransition
    });
    await input.flushRuntimeStore!();
    const after = loop.planHermesSkillPendingOutboxOnStore(runtimeStore, {
      homeDir,
      hermesHome,
      workspaceId,
      projectId,
      actorId
    });
    const humanLines = result.blocked
      ? [
          "Hermes pending outbox DRAIN refused",
          `scope: ${workspaceId}/${projectId}`,
          `blocked: ${result.blocked} (installed=${result.hostCapability.installed} compatible=${result.hostCapability.compatible} state=${result.hostCapability.state})`,
          `missing: ${result.hostCapability.missing.length > 0 ? result.hostCapability.missing.join(", ") : "probe integrity"}`,
          `waiting: ${result.waiting} deferred_class=${result.deferred.count} blockers=${result.blockerCount}`,
          "no Hub materialization was written and no pending record was terminalized."
        ]
      : [
          "Hermes pending outbox DRAIN",
          `scope: ${workspaceId}/${projectId}`,
          `root: ${result.root}`,
          `drained: applied=${result.applied} materialized=${result.materialized} not_materialized=${result.notMaterialized} failed=${result.failed} scanned=${result.scanned}/${limit}`,
          `held: waiting=${result.waiting} deferred_class=${result.deferred.count} blockers=${result.blockerCount}`,
          `remaining: drainable=${after.drainable} ready=${after.verdicts.ready} refused=${after.verdicts.refused} deferred=${after.verdicts.deferred}`,
          "order: the approved body is written under the Hub materialization root first, so Hermes observes it as already applied and removes the pending record without writing ~/.hermes/skills."
        ];
    return {
      command: "hermes-pending",
      mode: "drain",
      readOnly: false,
      scope: { workspaceId, projectId, actorId, warning: scopeWarning },
      bridge,
      drain: result,
      before: publicPlan(before, flags.verbose === true),
      transitions: publicTransitionPlan(transitionPlan, flags.verbose === true),
      after: publicPlan(after, flags.verbose === true),
      humanLines
    };
  }

  if (suppliedPlanHash !== planHash) {
    throw new Error(
      `hermes-pending plan hash mismatch (expected ${planHash}); the pending or governance state changed. ` +
      "Run read-only hermes-pending again and review the new plan before applying; no recovery was attempted."
    );
  }
  const recovery = loop.recoverHermesSkillPendingOutboxOnStore(runtimeStore, {
    homeDir,
    hermesHome,
    workspaceId,
    projectId,
    actorId,
    limit,
    plannedEntries: selected,
    quarantineMalformed: false,
    recoverySource: "operator-command"
  });
  await input.flushRuntimeStore!();
  const reconciliation = await loop.reconcileHermesSkillPendingDecisionsOnStore(runtimeStore, {
    homeDir,
    hermesHome,
    workspaceId,
    projectId,
    actorId,
    limit,
    allowedPendingFingerprints: transitionPlan.items
      .filter((item) => item.verdict === "apply" || item.verdict === "reject")
      .flatMap((item) => item.pendingFingerprint ? [item.pendingFingerprint] : []),
    flushBeforeExecute: input.flushRuntimeStore,
    executeTransition: input.executeTransition
  });
  await input.flushRuntimeStore!();
  const after = loop.planHermesSkillPendingOutboxOnStore(runtimeStore, {
    homeDir,
    hermesHome,
    workspaceId,
    projectId,
    actorId
  });
  const humanLines = [
    "Hermes pending outbox APPLY",
    `scope: ${workspaceId}/${projectId}`,
    `selected: ${selected.length}/${ready.length} plan-ready records (limit=${limit})`,
    `recovery: recovered=${recovery.recovered} deferred=${recovery.deferred} conflicts=${recovery.conflicts} failed=${recovery.failed} retained_for_retry=${recovery.retainedForRetry}`,
    `reconciliation: waiting=${reconciliation.waiting} applied=${reconciliation.applied} rejected=${reconciliation.rejected} failed=${reconciliation.failed}`,
    `remaining: drainable=${after.drainable} ready=${after.verdicts.ready} deferred=${after.verdicts.deferred} conflict=${after.verdicts.conflict} malformed=${after.verdicts.malformed} cross_scope=${after.verdicts["cross-scope"]}`,
    "durability: ingest state was flushed before native reconciliation; every native transition retains its planned-before-effect receipt and postcondition check."
  ];
  return {
    command: "hermes-pending",
    mode: "apply",
    readOnly: false,
    scope: { workspaceId, projectId, actorId, warning: scopeWarning },
    bridge,
    planHash,
    selection: { ready: ready.length, selected: selected.length, limit },
    recovery,
    reconciliation,
    before: publicPlan(before, flags.verbose === true),
    transitions: publicTransitionPlan(transitionPlan, flags.verbose === true),
    after: publicPlan(after, flags.verbose === true),
    humanLines
  };
}
