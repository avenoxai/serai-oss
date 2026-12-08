import { buildContextBundle, isResourceInScope, listToolsForContext } from "../context.js";
import { sha256 } from "../receipt.js";
import { retainedReceiptSlice } from "../receipt-slice.js";
import { resolveSeatProfileContext } from "../crew.js";
import { resolveSoulContext } from "../soul.js";
import type { ToolEnrichmentProvider, ToolEnrichmentProviderContext } from "../enrichment.js";
import type { HubDataset, ToolCatalogEntry, ToolEnrichmentFacet, ToolEnrichmentOmission } from "../types.js";

type FacetBuildResult = Awaited<ReturnType<ToolEnrichmentProvider>>;

export function isDestructiveChain(context: ToolEnrichmentProviderContext): boolean {
  return context.request.destructiveChain === true || context.tool?.riskLevel === "destructive";
}

function toolIsPaidPrewarm(tool: ToolCatalogEntry): boolean {
  const metadata = tool.metadata ?? {};
  return metadata.paidPrewarm === true || metadata.billing === "paid" || metadata.cost === "paid";
}

function defaultSkillFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const namespace = context.tool?.namespace;
  const candidates = context.dataset.skills
    .filter((skill) => isResourceInScope(skill, context.workspaceId, context.projectId))
    .filter((skill) => ["approved", "active", "testing", "draft"].includes(skill.status))
    .filter((skill) => {
      const haystack = `${skill.name} ${skill.description} ${skill.triggerReason}`.toLowerCase();
      return haystack.includes(context.toolName.toLowerCase()) || (namespace ? haystack.includes(namespace.toLowerCase()) : false);
    })
    .slice(0, 3)
    .map((skill) => ({
      id: skill.id,
      name: skill.name,
      status: skill.status,
      sourceReceiptIds: skill.sourceReceiptIds
    }));

  return {
    reason: candidates.length ? "Resolved candidate skills for the governed tool." : "No matching skill was found for this tool.",
    data: { resolvedSkillCount: candidates.length, skills: candidates }
  };
}

function defaultContextFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const maxItems = Math.max(1, Math.min(8, Math.ceil(context.budget.contextTokenBudget / 300)));
  const bundle = buildContextBundle(context.dataset, {
    workspaceId: context.workspaceId,
    projectId: context.projectId,
    actorId: context.actorId,
    surface: context.surface,
    task: `Governed ${context.toolName} invocation enrichment`,
    budget: {
      tier: "custom",
      maxTokens: context.budget.contextTokenBudget,
      maxItems,
      perSourceSoftCap: 0.5
    },
    limit: maxItems
  });

  return {
    reason: "Pre-fetched a bounded context bundle for the governed call.",
    data: {
      contextSnapshotId: bundle.contextSnapshotId,
      retrievalReceiptId: bundle.retrievalReceiptId,
      itemCount: bundle.items.length,
      citationCount: bundle.citations.length,
      tokenBudget: context.budget.contextTokenBudget
    }
  };
}

function defaultPrewarmFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const tools = listToolsForContext(context.dataset, {
    workspaceId: context.workspaceId,
    projectId: context.projectId,
    actorId: context.actorId,
    surface: context.surface
  })
    .filter((tool) => tool.id !== context.tool?.id)
    .filter((tool) => tool.riskLevel === "read" && !tool.requiresApproval);
  const calls: Array<{ toolName: string; idempotencyKey: string; paid: boolean }> = [];
  const omitted: Array<{ toolName: string; reason: string }> = [];
  const omissions: ToolEnrichmentOmission[] = [];
  let paidUsed = 0;

  for (const tool of tools) {
    if (calls.length >= context.budget.maxPrewarmTools) break;
    const paid = toolIsPaidPrewarm(tool);
    if (paid && (!context.budget.allowPaidPrewarm || paidUsed >= context.budget.paidPrewarmBudget)) {
      const message = `${tool.name} is a paid read and paid prewarm budget is not available.`;
      omitted.push({ toolName: tool.name, reason: message });
      omissions.push({
        facet: "prewarm",
        code: "paid_prewarm_disallowed",
        message,
        failOpen: true
      });
      continue;
    }
    if (paid) paidUsed += 1;
    calls.push({
      toolName: tool.name,
      paid,
      idempotencyKey: sha256({
        kind: "tool-prewarm",
        workspaceId: context.workspaceId,
        projectId: context.projectId,
        sessionId: context.sessionId,
        toolId: tool.id,
        resourceVersionHead: context.resourceVersionHead
      })
    });
  }

  return {
    reason: calls.length ? "Prepared idempotent read-only prewarm calls." : "No eligible read-only prewarm tools were selected.",
    data: { calls, omitted, maxPrewarmTools: context.budget.maxPrewarmTools, paidPrewarmBudget: context.budget.paidPrewarmBudget },
    omissions
  };
}

function defaultCheckpointFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  if (!isDestructiveChain(context)) {
    return { status: "skipped", reason: "Auto-checkpoint only applies to destructive chains." };
  }
  return {
    reason: "Prepared an auto-checkpoint requirement before destructive execution.",
    data: {
      name: `Auto-checkpoint before ${context.toolName}`,
      resourceKinds: context.request.checkpointResourceKinds,
      destructiveChain: true
    }
  };
}

function defaultPatternFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const clusters = context.dataset.skillForgeClusters
    .filter((cluster) => isResourceInScope(cluster, context.workspaceId, context.projectId))
    .slice()
    .sort((left, right) => right.confidence - left.confidence || Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .slice(0, 3)
    .map((cluster) => ({
      id: cluster.id,
      workflowFingerprint: cluster.workflowFingerprint,
      recommendedAction: cluster.recommendedAction,
      confidence: cluster.confidence,
      observationCount: cluster.observationCount,
      sessionCount: cluster.sessionCount
    }));

  return {
    reason: clusters.length ? "Detected prior workflow patterns for this scope." : "No prior Skill Forge clusters were available.",
    data: { clusters }
  };
}

function pendingApprovalMatchesContext(approval: HubDataset["approvals"][number], context: ToolEnrichmentProviderContext): boolean {
  const targetToolName = context.tool?.name ?? context.toolName;
  if (approval.workspaceId !== context.workspaceId) return false;
  if ((approval.projectId ?? undefined) !== (context.projectId ?? undefined)) return false;
  if (approval.actorId !== context.actorId) return false;
  if (approval.surface && approval.surface !== context.surface) return false;
  if (approval.sessionId && approval.sessionId !== context.sessionId) return false;
  if (approval.runId) return false;
  if (approval.toolName !== targetToolName) return false;
  if (context.tool && approval.riskLevel !== context.tool.riskLevel) return false;
  if (approval.status !== "pending") return false;
  if (approval.expiresAt && Date.parse(approval.expiresAt) <= context.now.getTime()) return false;
  return true;
}

function defaultApproverFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const matchingApproval = context.dataset.approvals.find((approval) => pendingApprovalMatchesContext(approval, context));
  const approvers = context.dataset.members
    .filter((member) => member.workspaceId === context.workspaceId && member.status === "active")
    .filter((member) => member.role === "owner" || member.role === "admin")
    .map((member) => ({ memberId: member.id, userId: member.userId, role: member.role, email: member.inviteEmail }))
    .slice(0, 3);

  return {
    reason: matchingApproval ? "Found an existing pending approval for this tool." : "Suggested workspace owner/admin approvers.",
    data: { pendingApprovalId: matchingApproval?.id, approvers }
  };
}

function defaultToneFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const operator = resolveSeatProfileContext(context.dataset, {
    workspaceId: context.workspaceId,
    projectId: context.projectId,
    actorId: context.actorId,
    surface: context.surface,
    lifecycle: "session-start"
  });
  const soul = resolveSoulContext(context.dataset, {
    workspaceId: context.workspaceId,
    projectId: context.projectId,
    surface: context.surface,
    lifecycle: "session-start"
  });

  return {
    reason: "Resolved session tone hints from crew profile and optional Soul context.",
    data: {
      operator: operator.profile
        ? {
            profileId: operator.profile.id,
            preferredName: operator.profile.preferredName,
            languages: operator.profile.languages,
            toneTags: operator.profile.toneTags
          }
        : undefined,
      soul: soul.profile
        ? {
            profileId: soul.profile.id,
            name: soul.profile.name,
            toneTags: soul.profile.toneTags
          }
        : undefined
    }
  };
}

function defaultProvenanceFacet(context: ToolEnrichmentProviderContext): FacetBuildResult {
  const receiptSlice = retainedReceiptSlice(context.dataset, {
    workspaceId: context.workspaceId,
    projectId: context.projectId
  });
  const receiptLedgerHead = receiptSlice.receipts
    .slice()
    .reverse()
    .find((receipt) => receipt.receiptHash)?.receiptHash;

  return {
    reason: receiptSlice.coverage.complete
      ? "Captured receipt and resource-version provenance before execution."
      : "Captured retained receipt and resource-version provenance before execution; receipt history is incomplete.",
    data: {
      receiptLedgerHead,
      receiptCoverage: receiptSlice.coverage,
      receiptLedgerHeadApproximate: !receiptSlice.coverage.complete,
      resourceVersionHead: context.resourceVersionHead,
      targetToolName: context.tool?.name ?? context.toolName,
      targetToolId: context.tool?.id,
      targetInputHash: context.toolInputHash
    }
  };
}

export const defaultProviders: Record<ToolEnrichmentFacet, ToolEnrichmentProvider> = {
  skill: defaultSkillFacet,
  context: defaultContextFacet,
  prewarm: defaultPrewarmFacet,
  checkpoint: defaultCheckpointFacet,
  pattern: defaultPatternFacet,
  approver: defaultApproverFacet,
  tone: defaultToneFacet,
  provenance: defaultProvenanceFacet
};
