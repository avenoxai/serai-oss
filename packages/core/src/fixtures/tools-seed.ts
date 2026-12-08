import type { ToolCatalogEntry } from "../types.js";
import { buildNativeFirstRunTools } from "../agent-enrollment.js";
import { publicOperationCatalogSchema } from "../public-operation-contracts.js";

type NativeToolEntry = Omit<ToolCatalogEntry, "workspaceId" | "projectId" | "scope" | "provider">;

function nativeProjectTool(entry: NativeToolEntry): ToolCatalogEntry {
  const { id, ...details } = entry;
  return {
    id,
    workspaceId: "ws_demo",
    projectId: "proj_serai",
    scope: "project",
    provider: "native",
    ...details
  };
}

function nativeGlobalTool(entry: NativeToolEntry): ToolCatalogEntry {
  const { id, ...details } = entry;
  return {
    id,
    workspaceId: "ws_demo",
    scope: "global",
    provider: "native",
    ...details
  };
}

export function buildDemoTools(extensionTools: ToolCatalogEntry[]): ToolCatalogEntry[] {
  return [
      ...buildNativeFirstRunTools("ws_demo"),
      nativeProjectTool({
        id: "tool_fact_write",
        name: "hub.record_fact",
        namespace: "hub",
        description: "Record a confirmed fact (entity triple) as org-truth, optionally grounded in a source receipt.",
        // write risk: org-truth is gated by the default write-approval policy, so nothing lands
        // without authorization. For standing, frictionless capture an operator grants a workspace
        // trust preset (always_allow hub.record_fact) — a deliberate, audited opt-in, not a silent
        // bypass. requiresApproval:false adds no approval beyond the risk default.
        riskLevel: "write",
        requiresApproval: false,
        inputSchema: {
          entityType: "string",
          entityId: "string",
          predicate: "string",
          value: "string",
          confidence: "number?",
          validAt: "string?",
          sourceReceiptId: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_propose",
        name: "hub.propose_skill",
        namespace: "hub",
        description: "Create a governed skill proposal through the hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          name: "string",
          description: "string",
          triggerReason: "string",
          draftContent: "string?",
          sourceReceiptIds: "string[]?",
          acknowledgedSimilarSkillIds: "string[]?",
          dedupDecision: "create-new|update-existing|abandon?",
          recommendationId: "string?",
          expectedRevision: "number?",
          evidence: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_add",
        name: "hub.add_skill",
        namespace: "hub",
        description: "Add an authored skill through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          name: "string",
          description: "string",
          triggerReason: "string",
          draftContent: "string?",
          sourceReceiptIds: "string[]?",
          acknowledgedSimilarSkillIds: "string[]?",
          dedupDecision: "create-new|update-existing|abandon?",
          evidence: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_apply_sync",
        name: "hub.apply_skill_sync",
        namespace: "hub",
        description: "Apply a planned skill sync through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: { scannedSkills: "NormalizedSkill[]" }
      }),
      nativeProjectTool({
        id: "tool_skill_forge_evaluate",
        name: "hub.evaluate_skill_forge",
        namespace: "hub",
        description: "Persist a Skill Forge evaluation through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          task: "string?",
          loadedSkillNames: "string[]?",
          toolCallCount: "number?",
          sourceReceiptIds: "string[]?",
          observations: "string[]?",
          workflowSummary: "string?",
          correction: "string?",
          errorRecovery: "string?",
          integrationPattern: "string?",
          repoConvention: "string?",
          explicitHumanRequest: "boolean?",
          // SKR-30 (autoskill-0912 W2): the caller's OWN closeout carriers. Both are
          // validated at the surface before the router sees them (the same two core
          // asserts `hub hook-stop` runs), and the live rows are widened by
          // supabase/migrations/20260912010000_skill_forge_closeout_input_fields.sql.
          noSkillReason: "string?",
          skillCloseoutUnavailable: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_forge_aggregate",
        name: "hub.run_skill_forge_aggregation",
        namespace: "hub",
        description: "Persist Skill Forge aggregation clusters through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {}
      }),
      nativeProjectTool({
        id: "tool_skill_forge_dismiss",
        name: "hub.dismiss_forge_recommendation",
        namespace: "hub",
        description: "Dismiss a Skill Forge recommendation through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          recommendationId: "string",
          reason: "string",
          expectedRevision: "number?",
          signalKind: "receipt-threshold|tool-sequence|loaded-skill-used|existing-skill-gap|user-correction|workflow-correction|error-recovery|integration-pattern|repo-convention|explicit-human-request?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_forge_feedback",
        name: "hub.record_skill_forge_feedback",
        namespace: "hub",
        description: "Record Skill Forge feedback through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          clusterId: "string?",
          candidateId: "string?",
          signalKind: "receipt-threshold|tool-sequence|loaded-skill-used|existing-skill-gap|user-correction|workflow-correction|error-recovery|integration-pattern|repo-convention|explicit-human-request?",
          verdict: "SkillForgeFeedbackVerdict?",
          reasonCode: "string?",
          mergeThreshold: "number?",
          observedLift: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_install",
        name: "hub.install_skill",
        namespace: "hub",
        description: "Promote a reviewed skill candidate through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: { skillId: "string", reason: "string?" }
      }),
      nativeProjectTool({
        id: "tool_skill_improvement_resolve",
        name: "hub.resolve_skill_improvement",
        namespace: "hub",
        description: "Resolve or dismiss a skill improvement through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          id: "string",
          resolution: "resolved|dismissed",
          reason: "string?",
          doctorFindings: "object[]?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_contribution_record",
        name: "hub.record_skill_contribution",
        namespace: "hub",
        description: "Record an evidence-first skill contribution through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          name: "string",
          content: "string",
          // S4 description budget: the governed route must be able to CARRY a description,
          // otherwise the closed catalog schema rejects it as unadvertised and the MCP/native
          // path silently bypasses the budget the CLI route enforces.
          description: "string?",
          triggerReason: "string?",
          proposedResourceId: "string?",
          sourceReceiptIds: "string[]?",
          toolSequence: "string[]?",
          compatibility: "string[]?",
          supportFiles: "string[]?",
          parentVersionId: "string?",
          recommendationId: "string?",
          expectedRevision: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_skill_merge",
        name: "hub.merge_skills",
        namespace: "hub",
        description: "Merge duplicate skills through the governed hub router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          targetIds: "string[]",
          name: "string",
          description: "string",
          content: "string",
          sourceReceiptIds: "string[]?",
          recommendationId: "string?",
          expectedRevision: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_sharing_promote_resource",
        name: "hub.promote_resource",
        namespace: "hub",
        description: "Promote a resource audience through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          resourceKind: "ShareableResourceKind",
          resourceId: "string",
          toAudience: "ResourceAudience",
          crewId: "string?",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_sharing_approve_resource_promotion",
        name: "hub.approve_resource_promotion",
        namespace: "hub",
        description: "Approve a pending resource promotion through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          promotionId: "string",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_sharing_grant_resource_share",
        name: "hub.grant_resource_share",
        namespace: "hub",
        description: "Grant resource access through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          resourceKind: "ShareableResourceKind",
          resourceId: "string",
          granteeWorkspaceId: "string",
          granteeOwnerId: "string?",
          permission: "SharePermission",
          ttlMinutes: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_sharing_revoke_resource_share",
        name: "hub.revoke_resource_share",
        namespace: "hub",
        description: "Revoke resource access through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          grantId: "string",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_sharing_create_resource_crew",
        name: "hub.create_resource_crew",
        namespace: "hub",
        description: "Create a resource crew through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          name: "string",
          slug: "string?",
          description: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_sharing_add_resource_crew_member",
        name: "hub.add_resource_crew_member",
        namespace: "hub",
        description: "Add a member to a resource crew through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          crewId: "string",
          ownerId: "string",
          memberId: "string?",
          role: "SeatRole?"
        }
      }),
      nativeProjectTool({
        id: "tool_goal_create",
        name: "hub.create_goal",
        namespace: "hub",
        description: "Create a goal profile through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          name: "string",
          description: "string?",
          anchors: "string[]?",
          sourceWeightOverrides: "object?",
          toolBoosts: "Record<string, number>?",
          skillBoosts: "Record<string, number>?",
          status: "GoalStatus?",
          sourceReceiptIds: "string[]?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_goal_update",
        name: "hub.update_goal",
        namespace: "hub",
        description: "Update a goal profile through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          goalId: "string",
          name: "string?",
          description: "string?",
          anchors: "string[]?",
          mergeAnchors: "boolean?",
          sourceWeightOverrides: "object?",
          toolBoosts: "Record<string, number>?",
          skillBoosts: "Record<string, number>?",
          status: "GoalStatus?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_goal_link_resource",
        name: "hub.link_resource_to_goal",
        namespace: "hub",
        description: "Link a resource boost to a goal through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          goalId: "string",
          resourceKind: "string",
          resourceId: "string",
          boost: "number?",
          sourceReceiptIds: "string[]?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_goal_unlink_resource",
        name: "hub.unlink_resource_from_goal",
        namespace: "hub",
        description: "Archive a goal resource link through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          goalId: "string",
          resourceKind: "string",
          resourceId: "string"
        }
      }),
      nativeProjectTool({
        id: "tool_run_start",
        name: "hub.start_run",
        namespace: "hub",
        description: "Start a canonical run through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          title: "string?",
          task: "string?",
          idempotencyKey: "string?",
          safeSummary: "object?",
          contextSnapshotId: "string?",
          contractHash: "string?",
          stateHash: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_run_append_event",
        name: "hub.append_run_event",
        namespace: "hub",
        description: "Append a run event through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          runId: "string",
          surface: "AgentSurface?",
          sessionId: "string?",
          eventType: "RunEventKind",
          status: "RunEventStatus?",
          title: "string?",
          safePayload: "object?",
          payloadRef: "string?",
          risk: "RiskLevel?",
          sensitivity: "SensitivityLevel?",
          toolName: "string?",
          receiptId: "string?",
          approvalId: "string?",
          policyDecisionEventId: "string?",
          hookEventId: "string?",
          warRoomEventId: "string?",
          contextSnapshotId: "string?",
          contractHash: "string?",
          stateHash: "string?",
          idempotencyKey: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_run_finish",
        name: "hub.finish_run",
        namespace: "hub",
        description: "Finish, fail, or cancel a run through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          runId: "string",
          surface: "AgentSurface?",
          sessionId: "string?",
          status: "succeeded|failed|cancelled",
          summary: "string?",
          safeSummary: "object?",
          receiptId: "string?",
          approvalId: "string?",
          contextSnapshotId: "string?",
          contractHash: "string?",
          stateHash: "string?",
          idempotencyKey: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_trigger_register",
        name: "hub.register_trigger",
        namespace: "hub",
        description: "Register an inbound trigger through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          kind: "TriggerKind?",
          managedBy: "TriggerManagedBy?",
          status: "TriggerStatus?",
          name: "string",
          displayName: "string?",
          description: "string?",
          sourceProvider: "string",
          sourceEvent: "string",
          codePath: "string?",
          codeSymbol: "string?",
          codeVersion: "string?",
          targetToolName: "string?",
          safeConfig: "object?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_trigger_record_inbound_event",
        name: "hub.record_inbound_event",
        namespace: "hub",
        description: "Record an inbound event through the governed tool router.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          triggerId: "string?",
          sourceProvider: "string",
          sourceEvent: "string",
          externalEventId: "string?",
          idempotencyKey: "string?",
          payload: "unknown?",
          payloadRef: "string?",
          safePayload: "object?",
          status: "InboundEventStatus?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_trigger_record_inbound_event_and_dispatch",
        name: "hub.record_inbound_event_and_dispatch",
        namespace: "hub",
        description: "Record and dispatch an inbound event through the governed tool router.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          triggerId: "string?",
          sourceProvider: "string",
          sourceEvent: "string",
          externalEventId: "string?",
          idempotencyKey: "string?",
          payload: "unknown?",
          payloadRef: "string?",
          safePayload: "object?",
          status: "InboundEventStatus?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_acp_descriptor",
        name: "hub.acp_descriptor",
        namespace: "hub",
        description: "Create an ACP descriptor capability snapshot through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          runId: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_acp_session",
        name: "hub.acp_session",
        namespace: "hub",
        description: "Create an ACP adapter session through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          runId: "string?",
          providerAdapter: "string?",
          providerClaims: "unknown?",
          providerMcpServers: "unknown[]?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_plan_recipe_run",
        name: "hub.plan_recipe_run",
        namespace: "hub",
        description: "Plan a recipe run through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          sessionId: "string?",
          recipeId: "string?",
          slug: "string?",
          versionId: "string?",
          paramValues: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_delegate_task",
        name: "hub.delegate_task",
        namespace: "hub",
        description: "Create a delegated workflow task through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          instructions: "string",
          source: "string?",
          runId: "string?",
          assignedActorId: "string?",
          assignedSurface: "AgentSurface?",
          providerAdapter: "string?",
          laneRole: "string?",
          fleetCategory: "string?",
          laneClaims: "string[]?",
          dependsOn: "string[]?",
          targetToolName: "string?",
          targetRecipeId: "string?",
          targetWorkflowId: "string?",
          context: "object?",
          sourceReceiptIds: "string[]?",
          idempotencyKey: "string?",
          requiresApproval: "boolean?",
          approvalReason: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_delegate_batch",
        name: "hub.delegate_batch",
        namespace: "hub",
        description: "Create a batch of delegated workflow tasks through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          runId: "string?",
          contextSnapshotId: "string?",
          fanOutGroupId: "string?",
          joinPolicy: "all|first-success|quorum:N?",
          requireFleetVerification: "boolean?",
          idempotencyKey: "string?",
          items: "object[]",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_join_fanout",
        name: "hub.join_fanout",
        namespace: "hub",
        description: "Join a delegated fan-out group through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          runId: "string",
          fanOutGroupId: "string",
          joinPolicy: "all|first-success|quorum:N",
          idempotencyKey: "string?",
          requireFleetVerification: "boolean?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_complete_task",
        name: "hub.complete_workflow_task",
        namespace: "hub",
        description: "Complete a workflow task through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          taskId: "string",
          claimToken: "string?",
          status: "succeeded|failed|blocked?",
          safeResult: "object?",
          error: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_cancel_task",
        name: "hub.cancel_workflow_task",
        namespace: "hub",
        description: "Cancel a workflow task through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          taskId: "string",
          claimToken: "string?",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_claim_task",
        name: "hub.claim_workflow_task",
        namespace: "hub",
        description: "Claim a workflow task through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          taskId: "string",
          leaseSeconds: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_create_schedule",
        name: "hub.create_workflow_schedule",
        namespace: "hub",
        description: "Create a workflow schedule through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          name: "string",
          description: "string?",
          targetKind: "WorkflowScheduleTargetKind",
          scope: "project|workspace?",
          nextRunAt: "string",
          intervalMinutes: "number?",
          targetRecipeId: "string?",
          targetRecipeSlug: "string?",
          targetToolName: "string?",
          targetWorkflowId: "string?",
          targetOperationId: "string?",
          paramValues: "object?",
          toolInput: "object?",
          timezone: "string?",
          idempotencyKey: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_pause_schedule",
        name: "hub.pause_workflow_schedule",
        namespace: "hub",
        description: "Pause or resume a workflow schedule through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          scheduleId: "string",
          paused: "boolean?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_run_schedule_now",
        name: "hub.run_workflow_schedule_now",
        namespace: "hub",
        description: "Run a workflow schedule immediately through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          scheduleId: "string",
          dueAt: "string?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_run_due_schedules",
        name: "hub.run_due_workflow_schedules",
        namespace: "hub",
        description: "Materialize due workflow schedules through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          now: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_reconcile_delegation",
        name: "hub.reconcile_delegation",
        namespace: "hub",
        description: "Plan or apply bounded delegation flywheel maintenance through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          apply: "boolean?",
          now: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_create_compaction_artifact",
        name: "hub.create_compaction_artifact",
        namespace: "hub",
        description: "Create a compaction artifact through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          kind: "CompactionArtifactKind?",
          title: "string",
          summary: "string",
          sessionId: "string?",
          runId: "string?",
          sourceRunId: "string?",
          sourceEventIds: "string[]?",
          content: "object?",
          sourceReceiptIds: "string[]?",
          idempotencyKey: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_ask_delegation_question",
        name: "hub.ask_delegation_question",
        namespace: "hub",
        description: "Ask a delegation question through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          taskId: "string",
          body: "string",
          question: "string?",
          options: "string[]?",
          proposedDefault: "string?",
          blocking: "boolean?",
          ttlMinutes: "number?",
          idempotencyKey: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_answer_delegation_question",
        name: "hub.answer_delegation_question",
        namespace: "hub",
        description: "Answer a delegation question through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          messageId: "string",
          answer: "string",
          decidedBy: "string?",
          ownerOverride: "boolean?",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_advise_delegation",
        name: "hub.advise_delegation",
        namespace: "hub",
        description: "Issue delegation guidance through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          taskId: "string",
          body: "string",
          guidance: "string?",
          decidedBy: "string?",
          metadata: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_acknowledge_delegation_guidance",
        name: "hub.acknowledge_delegation_guidance",
        namespace: "hub",
        description: "Acknowledge delegation guidance through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          messageId: "string",
          note: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_workflow_note_delegation_progress",
        name: "hub.note_delegation_progress",
        namespace: "hub",
        description: "Record delegation progress through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          taskId: "string",
          note: "string",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_create",
        name: "hub.create_document",
        namespace: "hub",
        description: "Create a scoped document through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          contextSourceId: "string?",
          documentId: "string?",
          sourceUri: "string?",
          path: "string?",
          title: "string?",
          mimeType: "string?",
          content: "string?",
          contentBase64: "string?",
          rawContentRef: "string?",
          metadata: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_update",
        name: "hub.update_document",
        namespace: "hub",
        description: "Update a scoped document through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          documentId: "string",
          parentRevisionId: "string?",
          contextSourceId: "string?",
          sourceUri: "string?",
          path: "string?",
          title: "string?",
          mimeType: "string?",
          content: "string?",
          contentBase64: "string?",
          rawContentRef: "string?",
          metadata: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_move",
        name: "hub.move_document",
        namespace: "hub",
        description: "Move or rename a scoped document through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          documentId: "string",
          parentRevisionId: "string?",
          path: "string",
          title: "string?",
          metadata: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_compile_context_source",
        name: "hub.compile_context_source",
        namespace: "hub",
        description: "Create or update a compiled context-source document through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          contextSourceId: "string",
          title: "string",
          content: "string",
          path: "string?",
          sourceRevisionIds: "string[]?",
          sourceChunkIds: "string[]?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_archive",
        name: "hub.archive_document",
        namespace: "hub",
        description: "Archive a scoped document through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          documentId: "string",
          parentRevisionId: "string?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_patch_lines",
        name: "hub.patch_document_lines",
        namespace: "hub",
        description: "Patch document lines through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          documentId: "string",
          parentRevisionId: "string?",
          startLine: "number",
          endLine: "number?",
          replacementContent: "string",
          metadata: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_document_restore_revision",
        name: "hub.restore_document_revision",
        namespace: "hub",
        description: "Restore a document revision through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          documentId: "string",
          targetRevisionId: "string",
          parentRevisionId: "string?",
          metadata: "object?",
          idempotencyKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_connector_register_mcp_connection",
        name: "hub.register_mcp_connection",
        namespace: "hub",
        description: "Register an MCP connection or discover and reconcile its tools through the governed tool router.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {
          connectionId: "string?",
          name: "string?",
          transport: "McpConnectionTransport?",
          endpoint: "string?",
          credentialRef: "string?",
          importTools: "boolean?",
          reusedConnection: "boolean?",
          riskLevel: "RiskLevel?",
          timeoutMs: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_connector_enable",
        name: "hub.enable_connector",
        namespace: "hub",
        description: "Enable a connector candidate through the governed tool router.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {
          provider: "IntegrationProvider",
          appSlug: "string",
          displayName: "string?",
          providerConnectionId: "string?",
          credentialRef: "string?",
          toolSlugs: "string[]?",
          toolDefinitions: "object[]?",
          authConfigId: "string?",
          callbackUrl: "string?",
          query: "string?",
          maxTools: "number?",
          riskLevel: "RiskLevel?"
        }
      }),
      nativeProjectTool({
        id: "tool_context_source_register",
        name: "hub.register_context_source",
        namespace: "hub",
        description: "Register a scoped context source through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          type: "ContextSourceType",
          name: "string",
          rootUri: "string",
          alias: "string?",
          includeGlobs: "string[]?",
          excludeGlobs: "string[]?",
          indexStrategy: "watch|manual|scheduled?"
        }
      }),
      nativeProjectTool({
        id: "tool_war_room_emit_event",
        name: "hub.emit_war_room_event",
        namespace: "hub",
        description: "Emit a safe war-room event through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          eventType: "WarRoomEventType",
          title: "string",
          safePayload: "object?",
          risk: "RiskLevel?",
          sensitivity: "SensitivityLevel?",
          approvalId: "string?",
          receiptId: "string?",
          handoffId: "string?",
          payloadRef: "string?",
          idempotencyKey: "string?",
          liveItemId: "string?",
          liveItemKind: "WorkflowLiveKind?",
          liveItemStatus: "WorkflowLiveStatus?"
        }
      }),
      nativeGlobalTool({
        id: "tool_extension_install",
        name: "hub.install_extension",
        namespace: "hub",
        description: "Install an extension through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          catalogEntryId: "string",
          credentialRefs: "Record<string,string>?",
          config: "object?",
          metadata: "object?"
        }
      }),
      nativeGlobalTool({
        id: "tool_extension_disable_install",
        name: "hub.disable_extension_install",
        namespace: "hub",
        description: "Disable an installed extension through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          installId: "string"
        }
      }),
      nativeProjectTool({
        id: "tool_extension_bind_tool",
        name: "hub.bind_extension_tool",
        namespace: "hub",
        description: "Bind an installed extension tool to a project through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          installId: "string",
          toolSlug: "string",
          allowedSurfaces: "AgentSurface[]?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_extension_activate_session",
        name: "hub.activate_session_extension",
        namespace: "hub",
        description: "Activate a session extension through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          bindingId: "string",
          surface: "AgentSurface?",
          sessionId: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_mode_set",
        name: "hub.set_mode",
        namespace: "hub",
        description: "Apply an operating mode through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          mode: "ModeName",
          surface: "AgentSurface?",
          scope: "workspace|project|session?",
          sessionId: "string?",
          ttlMs: "number?",
          targetActorId: "string?",
          surfaceOverride: "AgentSurface?"
        }
      }),
      nativeProjectTool({
        id: "tool_mode_clear",
        name: "hub.clear_mode",
        namespace: "hub",
        description: "Clear an operating mode through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          surface: "AgentSurface?",
          scope: "workspace|project|session?",
          sessionId: "string?",
          targetActorId: "string?",
          surfaceOverride: "AgentSurface?"
        }
      }),
      nativeProjectTool({
        id: "tool_mem0_status",
        name: "hub.get_memory_provider",
        namespace: "hub",
        description: "Inspect the active memory provider connection, offload status, and agent bootstrap commands.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          workspaceId: "string",
          projectId: "string?",
          actorId: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_mem0_bootstrap",
        name: "hub.bootstrap_mem0_agent",
        namespace: "hub",
        description: "Capture a mem0 agent account API key from mem0 init output and store only a vault reference in Serai.",
        riskLevel: "write",
        requiresApproval: false,
        inputSchema: {
          actorId: "string",
          agentCaller: "string?",
          mem0Output: "string?",
          apiKey: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_mem0_offload_plan",
        name: "hub.plan_memory_offload",
        namespace: "hub",
        description: "Tell an agent what useful existing memories to scan and offload before normal work starts.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          actorId: "string",
          limit: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_mem0_offload",
        name: "hub.offload_memory_to_mem0",
        namespace: "hub",
        description: "Route a safe durable memory candidate into mem0 through Serai's provider credential reference.",
        riskLevel: "write",
        requiresApproval: false,
        inputSchema: {
          namespace: "string",
          subject: "string",
          content: "string",
          confidence: "number?",
          originPath: "string?",
          sourceReceiptIds: "string[]"
        }
      }),
      nativeGlobalTool({
        id: "tool_soul_context",
        name: "hub.get_soul_context",
        namespace: "hub",
        description: "Resolve the optional Soul persona profile and lifecycle-specific injection policy for an agent.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          workspaceId: "string",
          projectId: "string?",
          surface: "AgentSurface",
          lifecycle: "session-start|compaction|manual"
        }
      }),
      nativeProjectTool({
        id: "tool_soul_profile_write",
        name: "hub.create_soul_profile",
        namespace: "hub",
        description: "Create a draft or active Soul persona profile with receipt-backed change evidence.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          name: "string",
          summary: "string",
          body: "string",
          status: "draft|active|disabled|archived?",
          visibility: "private|workspace|project?",
          injectionMode: "SoulInjectionMode",
          appliesToSurfaces: "AgentSurface[]?",
          toneTags: "string[]?",
          boundaries: "string[]?",
          anchors: "string[]?",
          evolveFromMemory: "boolean?",
          sourceReceiptIds: "string[]?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_soul_event_write",
        name: "hub.record_soul_event",
        namespace: "hub",
        description: "Append a receipt-backed Soul evolution event for persona drift or compaction recovery.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          profileId: "string",
          eventType: "SoulEventType",
          summary: "string",
          body: "string?",
          sourceReceiptIds: "string[]?"
        }
      }),
      nativeProjectTool({
        id: "tool_decrypt_payload",
        name: "hub.decrypt_payload",
        namespace: "hub",
        description: "Decrypt a scoped encrypted payload for an agent-visible excerpt.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          sealedPayload: "object",
          keyId: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_encrypt_payload",
        name: "hub.encrypt_payload",
        namespace: "hub",
        description: "Encrypt and persist a scoped sensitive payload through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          keyId: "string?",
          keyScope: "EncryptionKeyScope?",
          resourceType: "string",
          sensitivity: "SensitivityLevel?",
          plaintext: "string",
          aad: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_create_seat_profile",
        name: "hub.create_seat_profile",
        namespace: "hub",
        description: "Create a seat profile through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          memberId: "string",
          preferredName: "string",
          legalName: "string?",
          handle: "string?",
          pronouns: "string?",
          avatar: "string?",
          roleSummary: "string?",
          languages: "string[]?",
          timezone: "string?",
          briefing: "string?",
          toneTags: "string[]?",
          expertiseTags: "string[]?",
          boundaries: "string[]?",
          anchors: "string[]?",
          status: "SeatProfileStatus?",
          visibility: "SeatProfileVisibility?",
          injectionMode: "SeatProfileInjectionMode?",
          appliesToSurfaces: "AgentSurface[]?",
          sourceReceiptIds: "string[]?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_record_seat_profile_event",
        name: "hub.record_seat_profile_event",
        namespace: "hub",
        description: "Record a seat profile event through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          profileId: "string",
          eventType: "SeatProfileEventType?",
          summary: "string",
          body: "string?",
          sourceReceiptIds: "string[]?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_bind_agent_to_seat",
        name: "hub.bind_agent_to_seat",
        namespace: "hub",
        description: "Bind an agent to a seat profile through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          seatProfileId: "string",
          boundBy: "string?",
          sessionId: "string?",
          expiresAt: "string?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_revoke_agent_registration",
        name: "hub.revoke_agent_registration",
        namespace: "hub",
        description: "Revoke an agent-to-seat registration through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          registrationId: "string",
          revokedBy: "string?",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_create_seat_template",
        name: "hub.create_seat_template",
        namespace: "hub",
        description: "Create a seat template through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          key: "string?",
          label: "string",
          description: "string?",
          baseRole: "SeatRole",
          riskCeiling: "RiskLevel?",
          defaultAudience: "ResourceAudience?",
          capabilities: "object?",
          toolDefaults: "object[]?",
          isDefault: "boolean?",
          metadata: "object?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_update_seat_template",
        name: "hub.update_seat_template",
        namespace: "hub",
        description: "Update or archive a seat template through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          key: "string",
          label: "string?",
          description: "string?",
          baseRole: "SeatRole?",
          riskCeiling: "RiskLevel?",
          defaultAudience: "ResourceAudience?",
          capabilities: "object?",
          toolDefaults: "object[]?",
          isDefault: "boolean?",
          status: "SeatTemplateStatus?"
        }
      }),
      nativeProjectTool({
        id: "tool_crew_onboard_seat_from_template",
        name: "hub.onboard_seat_from_template",
        namespace: "hub",
        description: "Invite a seat under a template through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          templateKey: "string",
          role: "SeatRole?",
          userId: "string?",
          inviteEmail: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_member_invite",
        name: "hub.invite_member",
        namespace: "hub",
        description: "Invite a workspace member through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          role: "SeatRole",
          userId: "string?",
          inviteEmail: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_member_activate",
        name: "hub.activate_member",
        namespace: "hub",
        description: "Activate a workspace member through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          memberId: "string",
          userId: "string"
        }
      }),
      nativeProjectTool({
        id: "tool_member_change_role",
        name: "hub.change_member_role",
        namespace: "hub",
        description: "Change a workspace member role through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          memberId: "string",
          role: "SeatRole"
        }
      }),
      nativeProjectTool({
        id: "tool_member_disable",
        name: "hub.disable_member",
        namespace: "hub",
        description: "Disable a workspace member through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          memberId: "string",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_owner_elevation_grant",
        name: "hub.grant_owner_elevation",
        namespace: "hub",
        description: "Grant owner elevation through the governed tool router after owner authorization.",
        riskLevel: "destructive",
        requiresApproval: true,
        inputSchema: {
          targetActorId: "string?",
          tier: "OwnerElevationTier",
          grantedBy: "string?",
          reason: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_owner_elevation_revoke",
        name: "hub.revoke_owner_elevation",
        namespace: "hub",
        description: "Revoke owner elevation through the governed tool router after owner authorization.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          grantId: "string",
          revokedBy: "string?",
          reason: "string?"
        }
      }),
      nativeGlobalTool({
        id: "tool_elevated_create_project",
        name: "hub.create_project",
        namespace: "hub",
        description: "Create a project with a live owner-elevation grant through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          name: "string",
          slug: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_elevated_rename_project",
        name: "hub.rename_project",
        namespace: "hub",
        description: "Rename a project with a live owner-elevation grant through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          projectId: "string",
          name: "string"
        }
      }),
      nativeGlobalTool({
        id: "tool_invoke",
        name: "hub.invoke_tool",
        namespace: "hub",
        description: "Resolve, approve, execute, and receipt a governed tool invocation.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          toolName: "string",
          toolInput: "object?",
          approvalId: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_resource_version_write",
        name: "hub.record_resource_version",
        namespace: "hub",
        description: "Append a version record for a managed hub resource.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          resourceKind: "VersionedResourceKind",
          resourceId: "string?",
          resourceName: "string",
          operation: "create|update|deprecate|archive|restore|delete?",
          snapshot: "object",
          changeSummary: "string",
          sourceReceiptIds: "string[]?"
        }
      }),
      nativeProjectTool({
        id: "tool_record_receipt",
        name: "hub.record_receipt",
        namespace: "hub",
        description: "Record a manual receipt attestation through the governed router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          toolName: "string",
          riskLevel: "RiskLevel",
          status: "ReceiptStatus",
          input: "unknown",
          output: "unknown?",
          recordedApprovalId: "string?",
          previousReceiptHash: "string?"
        }
      }),
      nativeProjectTool({
        id: "tool_open_handoff",
        name: "hub.open_handoff",
        namespace: "hub",
        description: "Create a portable cross-agent handoff envelope.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          task: "string",
          summary: "string?",
          sessionId: "string?",
          targetActorId: "string?",
          targetSurface: "AgentSurface?",
          receiptIds: "string[]?",
          memoryIds: "string[]?",
          fileRefs: "string[]?",
          pendingApprovalIds: "string[]?",
          skillIds: "string[]?",
          blockers: "string[]?",
          ttlMinutes: "number?"
        }
      }),
      nativeProjectTool({
        id: "tool_load_handoff",
        name: "hub.load_handoff",
        namespace: "hub",
        description: "Load a portable handoff envelope and record who consumed it.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          handoffId: "string",
          sessionId: "string?",
          surface: "AgentSurface?"
        }
      }),
      // Operations Layer v1 (ADR adr-operations-layer-v1.md): datasets + operations native verbs.
      // Slugs align with the receipt tool names core mints (hub.dataset_create ↔ hub_dataset_create).
      // Reads at read risk, mutations at write risk; write gates follow the goal/soul preset.
      nativeProjectTool({
        id: "tool_dataset_create",
        name: "hub.dataset_create",
        namespace: "hub",
        description: "Create a typed, append-only dataset (row schema + dims) through the governed tool router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.dataset_create")
      }),
      nativeProjectTool({
        id: "tool_dataset_update",
        name: "hub.dataset_update",
        namespace: "hub",
        description: "Update a dataset's name, description, or status (row schema is immutable in v0).",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.dataset_update")
      }),
      nativeProjectTool({
        id: "tool_dataset_ingest",
        name: "hub.dataset_ingest",
        namespace: "hub",
        description: "Append a validated batch of rows to a dataset — one receipt per batch, atomic reject on any invalid row.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.dataset_ingest")
      }),
      nativeProjectTool({
        id: "tool_dataset_void_ingest",
        name: "hub.dataset_void_ingest",
        namespace: "hub",
        description: "Void an ingest batch; its rows are excluded from every subsequent query.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.dataset_void_ingest")
      }),
      nativeProjectTool({
        id: "tool_dataset_query",
        name: "hub.dataset_query",
        namespace: "hub",
        description: "Run the structured deterministic dataset query DSL (filter/group/aggregate; capped with an honest truncated flag).",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: publicOperationCatalogSchema("hub.dataset_query")
      }),
      nativeProjectTool({
        id: "tool_dataset_list",
        name: "hub.dataset_list",
        namespace: "hub",
        description: "List datasets in scope with schema, dims, row count, and freshness descriptors.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: publicOperationCatalogSchema("hub.dataset_list")
      }),
      nativeProjectTool({
        id: "tool_dataset_describe",
        name: "hub.dataset_describe",
        namespace: "hub",
        description: "Describe one dataset: schema, dims, row count, freshness, and ingest history head.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: publicOperationCatalogSchema("hub.dataset_describe")
      }),
      nativeProjectTool({
        id: "tool_operation_create",
        name: "hub.operation_create",
        namespace: "hub",
        description: "Create a named recurring operation (objective + KPI targets + playbook references) through the governed router.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_create")
      }),
      nativeProjectTool({
        id: "tool_operation_update",
        name: "hub.operation_update",
        namespace: "hub",
        description: "Update an operation's objective, KPIs, or composition references (versioned).",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_update")
      }),
      nativeProjectTool({
        id: "tool_operation_set_status",
        name: "hub.operation_set_status",
        namespace: "hub",
        description: "Transition an operation between draft, active, paused, and archived.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_set_status")
      }),
      nativeProjectTool({
        id: "tool_operation_link_dataset",
        name: "hub.operation_link_dataset",
        namespace: "hub",
        description: "Link a dataset to an operation with a read or write role.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_link_dataset")
      }),
      nativeProjectTool({
        id: "tool_operation_brief",
        name: "hub.operation_brief",
        namespace: "hub",
        description: "Compile the deterministic compounding brief: KPIs vs targets, last-K cycle ledger, dataset freshness, playbook pointers.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: publicOperationCatalogSchema("hub.operation_brief")
      }),
      nativeProjectTool({
        id: "tool_operation_list",
        name: "hub.operation_list",
        namespace: "hub",
        description: "List operations in scope (active first).",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: publicOperationCatalogSchema("hub.operation_list")
      }),
      nativeProjectTool({
        id: "tool_operation_cycle_open",
        name: "hub.operation_cycle_open",
        namespace: "hub",
        description: "Open the next operation cycle: reserves the cycle number, starts a run, and mints an assigned operation-cycle task.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_cycle_open")
      }),
      nativeProjectTool({
        id: "tool_operation_cycle_close",
        name: "hub.operation_cycle_close",
        namespace: "hub",
        description: "Close an open cycle: computes source-bound KPIs, merges agent-reported values, finishes the run and task.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_cycle_close")
      }),
      nativeProjectTool({
        id: "tool_operation_cycle_abandon",
        name: "hub.operation_cycle_abandon",
        namespace: "hub",
        description: "Abandon an open cycle that will not complete; fails the task and finishes the run with the reason.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: publicOperationCatalogSchema("hub.operation_cycle_abandon")
      }),
      nativeProjectTool({
        id: "tool_git_fetch",
        name: "git.fetch",
        namespace: "git",
        description: "Refresh remote refs with fetch using source-only refspecs (no ':' destination), inspect refs with ls-remote patterns, or list configured remotes with remote -v without changing the working tree or any remote.",
        riskLevel: "read",
        requiresApproval: false,
        inputSchema: {
          operation: "fetch|ls-remote|remote-v?",
          repoPath: "string?",
          remote: "string?",
          refspecs: "string[]?",
          prune: "boolean?",
          tags: "boolean?"
        }
      }),
      nativeProjectTool({
        id: "tool_git_push",
        name: "git.push",
        namespace: "git",
        description: "Publish one named local branch to the same branch on a configured remote, without force or ref deletion.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {
          repoPath: "string",
          remote: "string",
          branch: "string",
          expectedSha: "string",
          pushUrl: "string"
        }
      }),
      {
        id: "tool_github_push",
        workspaceId: "ws_demo",
        projectId: "proj_serai",
        scope: "project",
        integrationConnectionId: "int_github",
        provider: "composio",
        providerToolSlug: "GITHUB_PUSH_BRANCH",
        name: "github.push_branch",
        namespace: "github",
        description: "Push a branch through a connected GitHub account.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          repo: "string",
          branch: "string"
        }
      },
      {
        id: "tool_smartlead_campaign",
        workspaceId: "ws_demo",
        scope: "global",
        integrationConnectionId: "int_composio",
        provider: "composio",
        providerToolSlug: "SMARTLEAD_CREATE_CAMPAIGN",
        name: "smartlead.create_campaign",
        namespace: "smartlead",
        description: "Create an outbound campaign. External-facing by policy.",
        riskLevel: "external",
        requiresApproval: true,
        inputSchema: {
          campaignName: "string",
          leads: "array"
        }
      },
      {
        id: "tool_linear_issue",
        workspaceId: "ws_demo",
        scope: "global",
        provider: "composio",
        providerToolSlug: "LINEAR_CREATE_ISSUE",
        name: "linear.create_issue",
        namespace: "linear",
        description: "Create a Linear issue from agent output.",
        riskLevel: "write",
        requiresApproval: true,
        inputSchema: {
          team: "string",
          title: "string",
          description: "string"
        }
      },
      ...extensionTools
    ];
}
