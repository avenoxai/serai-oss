import { randomUUID } from "node:crypto";
import {
  approvalDecisionSessionIsBound,
  approvalMatchesApprovalScope,
  coerceReceiptUsageReport,
  computeGovernanceRoi,
  createReceipt,
  defaultCedarPolicyEngine,
  expiredApprovalCandidatesFromDataset,
  forceReleaseApprovalReservation,
  hasGovernancePrivilege,
  isHostExecutionTicketApproval,
  isoInstantToEpochMs,
  invokeToolThroughHub,
  listOwnerElevationGrants,
  resolveActorAccess,
  resolveApprovalExpiryAuthority,
  resolveOwnerElevation,
  resolveOwnerElevationAuthorizer as resolveCoreOwnerElevationAuthorizer,
  resolveToolAccessForActor,
  scopeReceipts,
  sha256,
  summarizeEnrichmentEnvelope,
  sweepExpiredApprovalsOnStore,
  type HubStore,
  type OwnerElevationTier,
  type PolicyActionFamily,
  type PolicyEffect,
  type PolicyResourceKind,
  type PolicyRuleRecord,
  type UUID
} from "@serai/core";
import {
  assertApprovalDecision,
  assertGatedRisk,
  assertReceiptStatus,
  assertRisk,
  assertSurface,
  assertToolExecutorBackend,
  parseMaybeJson
} from "../cli-validators.js";
import { CliInputError, nearestCommand } from "../cli-problem.js";
import { resolveRuntimeId, resolveRuntimeSessionId } from "../dispatch/helpers.js";

type InvokeToolInput = Parameters<typeof invokeToolThroughHub>[0];

export interface GovernanceCommandInput {
  command: string;
  flags: Record<string, unknown>;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  authSub?: string;
  /** True only when the caller actually supplied --status (not oclif's shared default). */
  statusFlagProvided?: boolean;
  /** Whether --session was on the command line, as opposed to folded in from the ambient host session. */
  sessionFlagProvided?: boolean;
  composioAdapter?: InvokeToolInput["composioAdapter"];
  invokeGovernedCliTool?: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
}

const POLICY_RESOURCE_KINDS = new Set<PolicyResourceKind | "*">([
  "Tool",
  "Memory",
  "Skill",
  "Receipt",
  "ContextSource",
  "Document",
  "*"
]);
const POLICY_ACTION_FAMILIES = new Set<PolicyActionFamily | "*">([
  "execute",
  "execute_without_approval",
  "read",
  "write",
  "delete",
  "policy_change",
  "approval",
  "execution",
  "*"
]);

function policyEffectFromCedar(policyText: string): PolicyEffect | undefined {
  const match = /\b(permit|forbid)\s*\(/.exec(policyText);
  return match?.[1] as PolicyEffect | undefined;
}

function policyDraftVersion(now: string): string {
  return `draft-${now.replace(/\D/g, "")}`;
}

function nearestMcpConnectionRefs(input: GovernanceCommandInput, connectionRef: string): string[] {
  const candidates = input.runtimeStore.snapshot().mcpConnections
    .filter((connection) =>
      connection.workspaceId === input.workspaceId &&
      (input.projectId
        ? connection.scope === "global" || connection.projectId === input.projectId
        : connection.scope === "global" && !connection.projectId)
    )
    .flatMap((connection) => [connection.id, connection.name]);
  const remaining = [...new Set(candidates)];
  const nearest: string[] = [];
  while (nearest.length < 3) {
    const next = nearestCommand(connectionRef, remaining);
    if (!next) break;
    nearest.push(next);
    remaining.splice(remaining.indexOf(next), 1);
  }
  return nearest;
}

function withNearestMcpConnectionRefs(
  input: GovernanceCommandInput,
  connectionRef: string,
  error: unknown
): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes(`MCP connection "${connectionRef}" was not found in this scope.`)) {
    return error instanceof Error ? error : new Error(message);
  }
  const nearest = nearestMcpConnectionRefs(input, connectionRef);
  return nearest.length > 0
    ? new Error(`${message} Nearest registered connection refs: ${nearest.map((ref) => `"${ref}"`).join(", ")}.`)
    : new Error(message);
}

/**
 * The session an approval decision may name (B-C3-APPROVAL-DECIDER-SESSION).
 *
 * `flags.session` is not always something the operator typed: the dispatcher folds the ambient
 * host session (SERAI_SESSION_ID, CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID...) into it, and that
 * id often has no durable session row bound to the deciding (workspace, project, actor) — a
 * decision typed in a shell that happens to live inside another project's agent session is the
 * ordinary case. The store refuses any explicit session that is not exactly bound, so handing it
 * the ambient id unchecked would turn a decision that works today into a refusal.
 *
 *  - a session typed with --session is passed through, and the store refuses a borrowed one
 *    loudly. The dispatcher reports whether the flag was on the command line (`typed`), so this
 *    holds even when the typed id equals the ambient one; a caller that cannot say (undefined)
 *    is treated as having typed any id that differs from the ambient one;
 *  - the ambient id is propagated only when the snapshot shows it bound to this decider;
 *    otherwise it is omitted, which keeps the conservative requester-session fallback.
 */
export function approvalDecisionSessionFlag(
  session: unknown,
  dataset: Parameters<typeof approvalDecisionSessionIsBound>[0],
  decider: { workspaceId: string; projectId?: string; actorId: string },
  typed?: boolean,
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const sessionId = typeof session === "string" && session.trim() ? session.trim() : undefined;
  if (!sessionId) return undefined;
  if (typed ?? sessionId !== resolveRuntimeSessionId(undefined, env)) return sessionId;
  return approvalDecisionSessionIsBound(dataset, { ...decider, sessionId }) ? sessionId : undefined;
}

export async function handleGovernanceCommand(input: GovernanceCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const assertOwnerElevationTier = (value: string): OwnerElevationTier => {
    if (value === "build" || value === "admin" || value === "root") return value;
    throw new Error(`Unknown owner-elevation tier "${value}"; expected build, admin, or root (full sudo).`);
  };
  // The owner-elevation grantor/revoker is never a flag value: core derives it from the ACTING
  // actor's workspace member and requires that member to be the workspace owner, so an actor held
  // by anyone else is refused before any write. --grantedBy/--revokedBy are confirmations only
  // (equal is accepted, anything else refused). A verified auth subject, when present, must
  // additionally be the workspace owner itself.
  const workspaceOwnerId = () =>
    runtimeStore.snapshot().workspaces.find((item) => item.id === workspaceId)?.ownerId;
  const resolveOwnerElevationAuthorizer = (flagName: "grantedBy" | "revokedBy") => {
    const ownerId = workspaceOwnerId();
    if (!ownerId) throw new Error(`Workspace ${workspaceId} does not resolve to an owner.`);
    const explicit = flags[flagName] ? String(flags[flagName]) : undefined;
    if (input.authSub) {
      if (input.authSub !== ownerId) throw new Error("Only the workspace owner can manage owner elevation.");
      if (explicit && explicit !== input.authSub) {
        throw new Error(`--${flagName} must match the verified auth subject.`);
      }
    }
    return resolveCoreOwnerElevationAuthorizer(runtimeStore.snapshot(), {
      workspaceId,
      principalId: actorId,
      claimed: explicit,
      field: flagName
    });
  };
  const assertPolicyAuthor = () => {
    const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
    if (!hasGovernancePrivilege(access.role)) {
      throw new Error("Authored policy changes require a workspace owner or admin actor.");
    }
    return access;
  };
  if (command === "policy-rule-upsert") {
    const access = assertPolicyAuthor();
    const cedarPolicy = flags.cedarPolicy ? String(flags.cedarPolicy).trim() : "";
    if (!cedarPolicy) throw new Error("policy-rule-upsert requires --cedarPolicy.");
    const validation = defaultCedarPolicyEngine.validateDraft(cedarPolicy);
    if (!validation.valid) {
      throw new Error(`Invalid Cedar policy: ${validation.errors.join("; ")}`);
    }

    const declaredEffect = policyEffectFromCedar(cedarPolicy);
    const requestedEffect = flags.effect ? String(flags.effect) : declaredEffect;
    if (requestedEffect !== "permit" && requestedEffect !== "forbid") {
      throw new Error("policy-rule-upsert requires --effect permit|forbid when the Cedar statement effect cannot be inferred.");
    }
    if (declaredEffect && requestedEffect !== declaredEffect) {
      throw new Error(`--effect ${requestedEffect} conflicts with the Cedar ${declaredEffect} statement.`);
    }
    const resourceKind = String(flags.resourceKind ?? "*") as PolicyResourceKind | "*";
    if (!POLICY_RESOURCE_KINDS.has(resourceKind)) {
      throw new CliInputError(`Unknown policy resource kind "${resourceKind}".`);
    }
    const actionFamily = String(flags.actionFamily ?? "*") as PolicyActionFamily | "*";
    if (!POLICY_ACTION_FAMILIES.has(actionFamily)) {
      throw new CliInputError(`Unknown policy action family "${actionFamily}".`);
    }
    const ruleKey = flags.ruleKey ? String(flags.ruleKey).trim() : "";
    if (!ruleKey) throw new Error("policy-rule-upsert requires --ruleKey.");

    const dataset = runtimeStore.snapshot();
    const requestedBundleId = flags.bundleId ? String(flags.bundleId) : undefined;
    let bundle = requestedBundleId
      ? dataset.policyBundles.find((candidate) => candidate.id === requestedBundleId && candidate.workspaceId === workspaceId)
      : dataset.policyBundles
          .filter((candidate) =>
            candidate.workspaceId === workspaceId &&
            candidate.scope === "global" &&
            !candidate.projectId &&
            candidate.status === "draft"
          )
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    if (requestedBundleId && !bundle) {
      // Fixed text: the failure envelope runs the message through the transient classifier, so a
      // bundle id such as `bundle-503` must not decide the verdict. The id travels in `bundleId`.
      throw Object.assign(new Error("Policy bundle not found in this workspace."), {
        code: "policy_bundle_not_found",
        bundleId: requestedBundleId
      });
    }
    if (bundle && bundle.status !== "draft") {
      throw new Error(`Policy rules may only be changed in a draft bundle; ${bundle.id} is ${bundle.status}.`);
    }

    const now = new Date().toISOString();
    const createdBundle = !bundle;
    const bundleId = bundle?.id ?? randomUUID();
    const existingRule = dataset.policyRules.find((candidate) =>
      candidate.bundleId === bundleId && candidate.ruleKey === ruleKey
    );
    const rule: PolicyRuleRecord = {
      id: existingRule?.id ?? randomUUID(),
      workspaceId,
      projectId: bundle?.projectId,
      scope: bundle?.scope ?? "global",
      bundleId,
      ruleKey,
      effect: requestedEffect,
      resourceKind,
      actionFamily,
      cedarPolicy,
      metadata: {
        ...(existingRule?.metadata ?? {}),
        ...(flags.name ? { name: String(flags.name) } : {}),
        authoredBy: actorId,
        authoredVia: "cli"
      },
      createdAt: existingRule?.createdAt ?? now
    };
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      actorId,
      toolName: "hub_policy_rule_upsert",
      riskLevel: "write",
      status: "executed",
      outputHash: sha256({ bundleId, rule }),
      input: {
        bundleId,
        ruleKey,
        effect: requestedEffect,
        resourceKind,
        actionFamily
      },
      safeSummary: { decision: `Upserted authored policy rule ${ruleKey} in a draft bundle.` },
      metadata: {
        producer: "cli.policy-rule-upsert",
        policyBundleId: bundleId,
        policyRuleId: rule.id,
        createdBundle,
        authorizedRole: access.role
      }
    }));
    if (!bundle) {
      bundle = runtimeStore.appendPolicyBundle({
        id: bundleId,
        workspaceId,
        scope: "global",
        bundleKey: flags.bundleKey ? String(flags.bundleKey) : "workspace-authored-policy",
        name: flags.name ? String(flags.name) : "Workspace authored policy",
        version: policyDraftVersion(now),
        namespace: "Vegrun",
        status: "draft",
        sourceReceiptId: receipt.id,
        createdBy: access.userId ?? actorId,
        createdAt: now,
        updatedAt: now
      });
    }
    const persistedRule = runtimeStore.upsertPolicyRule(rule);
    return { bundle, rule: persistedRule, receipt, createdBundle };
  }

  if (command === "policy-bundle-set-status") {
    const access = assertPolicyAuthor();
    const bundleId = flags.bundleId ? String(flags.bundleId) : "";
    if (!bundleId) throw new Error("policy-bundle-set-status requires --bundleId.");
    const status = String(flags.status ?? "");
    if (status !== "active" && status !== "archived") {
      throw new Error("policy-bundle-set-status requires --status active|archived.");
    }
    const dataset = runtimeStore.snapshot();
    const bundle = dataset.policyBundles.find((candidate) =>
      candidate.id === bundleId &&
      candidate.workspaceId === workspaceId &&
      (candidate.scope === "global" || candidate.projectId === projectId)
    );
    if (!bundle) {
      throw Object.assign(new Error("Policy bundle not found in this scope."), { code: "policy_bundle_not_found", bundleId });
    }
    const ruleCount = dataset.policyRules.filter((rule) => rule.bundleId === bundle.id).length;
    if (status === "active" && ruleCount === 0) {
      throw new Error("Refusing to activate an empty authored policy bundle: default-deny would block every covered request.");
    }
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId: bundle.projectId,
      actorId,
      toolName: "hub_policy_bundle_set_status",
      riskLevel: "destructive",
      status: "executed",
      outputHash: sha256({ bundleId, status, priorStatus: bundle.status }),
      input: { bundleId, status, priorStatus: bundle.status, ruleCount },
      safeSummary: { decision: `Set authored policy bundle ${bundle.bundleKey} to ${status}.` },
      metadata: {
        producer: "cli.policy-bundle-set-status",
        policyBundleId: bundleId,
        authorizedRole: access.role,
        ruleCount
      }
    }));
    const updatedBundle = runtimeStore.setPolicyBundleStatus({
      workspaceId,
      projectId: bundle.projectId,
      bundleId,
      status
    });
    return { bundle: updatedBundle, receipt };
  }
  if (command === "invoke-tool") {
        const hasTool = Boolean(flags.tool);
        const hasConnection = Boolean(flags.connection);
        const hasProviderTool = Boolean(flags.providerTool);
        if (hasTool && (hasConnection || hasProviderTool)) {
          throw new Error("invoke-tool accepts either --tool or --connection with --providerTool, not both.");
        }
        if (hasConnection && !hasProviderTool) {
          throw new Error("invoke-tool requires both --connection and --providerTool for passthrough.");
        }
        if (!hasTool && !hasProviderTool) {
          throw new Error("invoke-tool requires --tool or both --connection and --providerTool.");
        }
        const authored = {
          store: runtimeStore,
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          sessionId: flags.session ? String(flags.session) : undefined,
          runId: flags.runId ? String(flags.runId) : undefined,
          toolInput: flags.input ? parseMaybeJson(String(flags.input)) : flags.subject ? parseMaybeJson(String(flags.subject)) : undefined,
          approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
          executorBackend: flags.executorBackend ? assertToolExecutorBackend(String(flags.executorBackend)) : undefined,
          usage: flags.usage ? coerceReceiptUsageReport(parseMaybeJson(String(flags.usage))) : undefined,
          hostTransport: flags.hostTransport === true ? ("offer" as const) : undefined,
          composioAdapter: input.composioAdapter
        };
        const invokeResult = hasTool
          ? await invokeToolThroughHub({ ...authored, toolName: String(flags.tool) })
          : await invokeToolThroughHub({
              ...authored,
              ...(hasConnection ? { connectionRef: String(flags.connection) } : {}),
              providerToolName: String(flags.providerTool)
            }).catch((error) => {
              if (!hasConnection) throw error;
              throw withNearestMcpConnectionRefs(input, String(flags.connection), error);
            });
        // P1.B3 parity with the MCP wire: the CLI has no enrichment request flag, so every
        // call is implicit — executed decisions ship the compact summary, non-executed
        // decisions keep the full envelope (its diagnostic value is real there).
        return invokeResult.decision === "executed"
          ? { ...invokeResult, enrichment: summarizeEnrichmentEnvelope(invokeResult.enrichment) }
          : invokeResult;
      }


  if (command === "approvals") {
        const validStatuses = ["pending", "approved", "rejected", "expired"] as const;
        // The oclif `status` flag is shared across verbs and carries default "executed"
        // for the receipt verb; plain `hub approvals` therefore arrives with
        // flags.status === "executed" even when the user passed nothing. Treat exactly
        // that leaked sentinel as "no filter" so the default listing stays unfiltered.
        const rawStatus = flags.status === undefined ? undefined : String(flags.status).trim();
        const statusFlagProvided = input.statusFlagProvided ?? (rawStatus !== undefined && rawStatus !== "executed");
        const requestedStatus = statusFlagProvided ? rawStatus : undefined;
        if (requestedStatus && !validStatuses.includes(requestedStatus as typeof validStatuses[number])) {
          throw new CliInputError(`Unknown approval status "${requestedStatus}"; expected pending, approved, rejected, or expired.`);
        }
        return {
          approvals: runtimeStore.snapshot().approvals.filter((item) =>
            item.workspaceId === workspaceId &&
            !isHostExecutionTicketApproval(item) &&
            (!projectId || !item.projectId || item.projectId === projectId) &&
            (!requestedStatus || item.status === requestedStatus)
          )
        };

  }

  if (command === "approval:sweep") {
        const now = flags.now !== undefined ? String(flags.now) : new Date().toISOString();
        if (flags.dryRun) {
          const candidates = expiredApprovalCandidatesFromDataset(runtimeStore.snapshot(), {
            workspaceId,
            projectId,
            actorId,
            now
          });
          return {
            dryRun: true,
            now,
            wouldExpire: candidates.map((approval) => ({
              id: approval.id,
              toolName: approval.toolName,
              actorId: approval.actorId,
              projectId: approval.projectId,
              requestedAt: approval.requestedAt,
              expiresAt: approval.expiresAt,
              status: approval.status,
              resolution: "expired-unattended"
            }))
          };
        }
        // The dry run above is a read and previews any clock. A real sweep writes approval state
        // and receipts, so it is authorized up front, whether or not anything is due: a valid
        // clock, a write-privileged seat, and a --now ahead of the hub clock only for an owner or
        // admin. The store applies the same chain to every expiry it is asked to make.
        resolveApprovalExpiryAuthority(runtimeStore.snapshot(), { workspaceId, projectId, actorId, now });
        const result = sweepExpiredApprovalsOnStore(runtimeStore, {
          workspaceId,
          projectId,
          actorId,
          now
        });
        return {
          dryRun: false,
          now: result.now,
          expired: result.expired.map(({ approval, receipt }) => ({
            id: approval.id,
            toolName: approval.toolName,
            actorId: approval.actorId,
            projectId: approval.projectId,
            requestedAt: approval.requestedAt,
            expiresAt: approval.expiresAt,
            status: approval.status,
            resolution: approval.decisionReason,
            receiptId: receipt.id
          }))
        };

  }

  if (command === "approval:deny-stale") {
        const reason = flags.reason ? String(flags.reason) : "";
        if (!reason.trim()) throw new Error("approval deny-stale requires --reason \"<why>\".");
        const olderThanDays = Number(flags.olderThanDays ?? flags.olderThan ?? "");
        if (!Number.isFinite(olderThanDays) || olderThanDays <= 0) {
          throw new Error("approval deny-stale requires --olderThanDays <positive number>.");
        }
        const suppliedNowMs = flags.now !== undefined ? isoInstantToEpochMs(String(flags.now)) : Date.now();
        if (suppliedNowMs === null) throw new CliInputError(`Invalid approval deny-stale clock: ${String(flags.now)}`, "INVALID_TOOL_INPUT");
        const now = new Date(suppliedNowMs);
        const cutoffMs = now.getTime() - olderThanDays * 24 * 60 * 60 * 1000;
        const stale = runtimeStore.snapshot().approvals
          .filter((approval) =>
            approval.status === "pending" &&
            !isHostExecutionTicketApproval(approval) &&
            approvalMatchesApprovalScope(approval, { workspaceId, projectId }) &&
            Date.parse(approval.requestedAt) <= cutoffMs
          )
          .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt));
        if (flags.dryRun) {
          return {
            dryRun: true,
            now: now.toISOString(),
            olderThanDays,
            cutoff: new Date(cutoffMs).toISOString(),
            wouldDeny: stale.map((approval) => ({
              id: approval.id,
              toolName: approval.toolName,
              actorId: approval.actorId,
              projectId: approval.projectId,
              requestedAt: approval.requestedAt,
              expiresAt: approval.expiresAt,
              status: approval.status,
              reason
            }))
          };
        }
        const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
        if (!access.userId) {
          throw new Error("approval deny-stale requires an enrolled actor with an owning user.");
        }
        const denied: ReturnType<HubStore["decideApproval"]>[] = [];
        for (const approval of stale) {
          try {
            denied.push(runtimeStore.decideApproval({
              workspaceId,
              projectId: approval.projectId,
              actorId,
              approvalId: approval.id,
              decision: "rejected",
              decidedBy: access.userId,
              reason,
              ownerOverride: flags.ownerOverride ? true : undefined,
              now: now.toISOString()
            }));
          } catch (err) {
            // Tolerate concurrent approval decisions: if an operator, agent or sweep
            // decided or expired the approval between stale snapshot and mutation, skip it.
            if (err instanceof Error && err.message.includes("is already")) {
              continue;
            }
            throw err;
          }
        }
        return {
          dryRun: false,
          now: now.toISOString(),
          olderThanDays,
          cutoff: new Date(cutoffMs).toISOString(),
          denied: denied.map(({ approval, receipt }) => ({
            id: approval.id,
            toolName: approval.toolName,
            actorId: approval.actorId,
            projectId: approval.projectId,
            requestedAt: approval.requestedAt,
            status: approval.status,
            reason: approval.decisionReason,
            receiptId: receipt.id
          }))
        };

  }

  if (command === "approval") {
        const toolName = flags.tool ? String(flags.tool) : "hub.get_context";
        const surface = assertSurface(String(flags.surface));
        const access = resolveToolAccessForActor(runtimeStore.snapshot(), {
          workspaceId,
          projectId,
          actorId,
          surface,
          toolName
        });
        if (access.decision !== "allowed" || !access.tool) {
          throw new Error(access.reason);
        }
        const plan = runtimeStore.requestApproval({
          workspaceId,
          projectId,
          actorId,
          surface,
          sessionId: flags.session ? String(flags.session) : undefined,
          toolName: access.tool.name,
          reason: flags.reason ? String(flags.reason) : "Agent requested approval for a gated action.",
          riskLevel: assertGatedRisk(String(flags.risk === "read" ? "write" : flags.risk)),
          input: flags.input ? parseMaybeJson(String(flags.input)) : flags.subject ? parseMaybeJson(String(flags.subject)) : undefined
        });
        return plan;
      }


  if (command === "approval:decide") {
        const approvalId = flags.approval ? String(flags.approval) : flags.approvalId ? String(flags.approvalId) : "";
        if (!approvalId) throw new Error("approval decide requires --approval <id>.");
        if (!flags.decision) throw new Error("approval decide requires --decision approve|deny.");
        const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
        if (!access.userId) {
          throw new Error("approval decide requires an enrolled actor with an owning user.");
        }
        return runtimeStore.decideApproval({
          workspaceId,
          projectId,
          actorId,
          sessionId: approvalDecisionSessionFlag(flags.session, runtimeStore.snapshot(), { workspaceId, projectId, actorId }, input.sessionFlagProvided),
          approvalId,
          decision: assertApprovalDecision(String(flags.decision)),
          decidedBy: access.userId,
          reason: flags.reason ? String(flags.reason) : "Operator decision recorded from CLI.",
          ownerOverride: flags.ownerOverride ? true : undefined
        });
      }


  if (command === "approval:release-reservation") {
        // F1 escape hatch (security-audit-consolidated-2026-07-06 §F1): after the fail-closed fix, an
        // ambiguous executor outcome (timed_out / adapter_failed) deliberately does NOT auto-release its
        // one-time approval reservation, so a flaky adapter can wedge a human-granted approval with no
        // consumer. This owner/admin-gated, receipted verb reopens such a reservation. Core enforces the
        // governance-privilege gate and the non-blank reason; we pre-check for a friendlier CLI message
        // (mirroring approval:deny-stale) and surface core's errors verbatim.
        const approvalId = flags.approval ? String(flags.approval) : flags.approvalId ? String(flags.approvalId) : "";
        if (!approvalId) throw new Error("approval release-reservation requires --approval <id>.");
        const reason = flags.reason ? String(flags.reason) : "";
        if (!reason.trim()) throw new Error("approval release-reservation requires --reason \"<why>\".");
        const { approval, receipt } = await forceReleaseApprovalReservation({
          store: runtimeStore,
          workspaceId,
          projectId,
          actorId,
          approvalId,
          reason,
          surface: flags.surface ? assertSurface(String(flags.surface)) : undefined,
          sessionId: flags.session ? String(flags.session) : undefined
        });
        return {
          released: {
            approvalId: approval.id,
            toolName: approval.toolName,
            projectId: approval.projectId,
            receiptId: receipt.id,
            reason
          },
          approval,
          receipt
        };

  }

  if (command === "receipts") {
        return {
          receipts: runtimeStore.snapshot().receipts.filter((item) => item.workspaceId === workspaceId && (!projectId || !item.projectId || item.projectId === projectId))
        };

  }

  if (command === "receipt") {
        const input = {
          subject: flags.subject ? String(flags.subject) : "manual CLI receipt",
          content: flags.content ? String(flags.content) : undefined
        };
        const receipt = runtimeStore.appendReceipt(createReceipt({
          workspaceId,
          projectId,
          actorId,
          sessionId: flags.session ? String(flags.session) : undefined,
          toolName: flags.tool ? String(flags.tool) : "hub.get_context",
          riskLevel: assertRisk(String(flags.risk)),
          status: assertReceiptStatus(String(flags.status)),
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
          outputHash: flags.content ? sha256(String(flags.content)) : undefined,
          metadata: { origin: "manual", producer: "cli.receipt", trustedExecution: false },
          input
        }));
        return { receipt };
      }


  if (["roi", "governance-roi"].includes(command)) {
        // Read-side governance ROI over the receipt ledger for the resolved scope.
        // Deterministic projection; the hub runs no model and writes nothing here.
        const receipts = scopeReceipts(runtimeStore.snapshot().receipts, { workspaceId, projectId });
        return {
          command: "roi",
          scope: { workspaceId, projectId },
          ...computeGovernanceRoi(receipts)
        };
      }


  if (command === "elevation") {
        // Read the owner-elevation ("sudo mode") posture for an agent: strongest active tier, the
        // capabilities it unlocks, and the full grant history. Target defaults to the acting actor.
        const target = flags.targetActor ? String(resolveRuntimeId(String(flags.targetActor))) : actorId;
        const dataset = runtimeStore.snapshot();
        const resolved = resolveOwnerElevation(dataset, workspaceId, target);
        return {
          actorId: target,
          enabled: Boolean(resolved.tier),
          tier: resolved.tier ?? null,
          capabilities: resolved.capabilities,
          activeGrant: resolved.grant ?? null,
          grants: listOwnerElevationGrants(dataset, workspaceId, { actorId: target })
        };
      }


  if (command === "elevation-grant") {
        if (!flags.tier) throw new Error("elevation-grant requires --tier (build, admin, or root).");
        const target = flags.targetActor ? String(resolveRuntimeId(String(flags.targetActor))) : actorId;
        const grantedBy = resolveOwnerElevationAuthorizer("grantedBy");
        if (!input.invokeGovernedCliTool) throw new Error("elevation-grant requires the governed tool executor.");
        return input.invokeGovernedCliTool("hub.grant_owner_elevation", {
          targetActorId: target,
          tier: assertOwnerElevationTier(String(flags.tier)),
          grantedBy,
          ...(flags.reason ? { reason: String(flags.reason) } : {})
        });
      }


  if (command === "elevation-revoke") {
        if (!flags.grantId) throw new Error("elevation-revoke requires --grantId.");
        const revokedBy = resolveOwnerElevationAuthorizer("revokedBy");
        if (!input.invokeGovernedCliTool) throw new Error("elevation-revoke requires the governed tool executor.");
        return input.invokeGovernedCliTool("hub.revoke_owner_elevation", {
          grantId: String(flags.grantId),
          revokedBy,
          ...(flags.reason ? { reason: String(flags.reason) } : {})
        });
      }


  throw new Error(`Unsupported governance command: ${command}`);
}
