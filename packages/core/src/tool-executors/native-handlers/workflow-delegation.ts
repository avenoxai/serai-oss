import { delegateBatchViaStore, delegateTaskViaStore } from "../../delegation.js";
import { reconcileFlywheelOnStore } from "../../flywheel-maintenance.js";
import {
  runDueWorkflowSchedulesViaStore,
  runWorkflowScheduleNowViaStore,
  workflowScheduleResultForCaller,
  workflowSchedulesDueResultForCaller
} from "../../scheduler.js";
import { recordInboundEventAndDispatchViaStore, recordInboundEventViaStore } from "../../triggers.js";
import type {
  AgentSurface,
  CompactionArtifactKind,
  InboundEventStatus,
  TriggerKind,
  TriggerManagedBy,
  TriggerStatus,
  WorkflowScheduleTargetKind,
  WorkflowTaskStatus
} from "../../types.js";
import type { ToolExecutionInput } from "../../tool-executors.js";
import { claimWorkflowTaskViaStore, type JoinPolicy } from "../../workflow-runs.js";
import {
  agentSurfaceField,
  booleanField,
  numberField,
  optionalRecordField,
  positiveIntegerField,
  recordArrayField,
  requireOneStringField,
  requireStringField,
  stringArrayField,
  stringField
} from "../field-parsers.js";
import { actorOwnerIdForNativeMutation, getNativeStore } from "../native-context.js";

export async function handleWorkflowDelegation(input: ToolExecutionInput, toolInput: Record<string, unknown>): Promise<unknown | undefined> {
  switch (input.tool.name) {
    case "hub.register_trigger": {
      const store = getNativeStore(input);
      return store.registerTrigger({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        ownerId: actorOwnerIdForNativeMutation(store, input, "Registering triggers"),
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        kind: (stringField(toolInput, "kind") as TriggerKind | undefined) ?? "webhook",
        managedBy: (stringField(toolInput, "managedBy") as TriggerManagedBy | undefined) ?? "code",
        status: stringField(toolInput, "status") as TriggerStatus | undefined,
        name: requireStringField(toolInput, "name", input.tool.name),
        displayName: stringField(toolInput, "displayName"),
        description: stringField(toolInput, "description"),
        sourceProvider: requireStringField(toolInput, "sourceProvider", input.tool.name),
        sourceEvent: requireStringField(toolInput, "sourceEvent", input.tool.name),
        codePath: stringField(toolInput, "codePath"),
        codeSymbol: stringField(toolInput, "codeSymbol"),
        codeVersion: stringField(toolInput, "codeVersion"),
        targetToolName: stringField(toolInput, "targetToolName"),
        safeConfig: optionalRecordField(toolInput, "safeConfig"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.record_inbound_event": {
      const store = getNativeStore(input);
      return recordInboundEventViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        triggerId: stringField(toolInput, "triggerId"),
        sourceProvider: requireStringField(toolInput, "sourceProvider", input.tool.name),
        sourceEvent: requireStringField(toolInput, "sourceEvent", input.tool.name),
        externalEventId: stringField(toolInput, "externalEventId"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        payload: toolInput.payload,
        payloadRef: stringField(toolInput, "payloadRef"),
        safePayload: optionalRecordField(toolInput, "safePayload"),
        status: stringField(toolInput, "status") as InboundEventStatus | undefined,
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.record_inbound_event_and_dispatch": {
      const store = getNativeStore(input);
      return recordInboundEventAndDispatchViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        triggerId: stringField(toolInput, "triggerId"),
        sourceProvider: requireStringField(toolInput, "sourceProvider", input.tool.name),
        sourceEvent: requireStringField(toolInput, "sourceEvent", input.tool.name),
        externalEventId: stringField(toolInput, "externalEventId"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        payload: toolInput.payload,
        payloadRef: stringField(toolInput, "payloadRef"),
        safePayload: optionalRecordField(toolInput, "safePayload"),
        status: stringField(toolInput, "status") as InboundEventStatus | undefined,
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.acp_descriptor": {
      const store = getNativeStore(input);
      return store.createAcpDescriptor({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        runId: stringField(toolInput, "runId"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.acp_session": {
      const store = getNativeStore(input);
      const providerMcpServers = toolInput.providerMcpServers;
      if (providerMcpServers !== undefined && !Array.isArray(providerMcpServers)) {
        throw new Error(`${input.tool.name} providerMcpServers must be an array.`);
      }
      return store.createAcpSession({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        runId: stringField(toolInput, "runId"),
        providerAdapter: stringField(toolInput, "providerAdapter"),
        providerClaims: toolInput.providerClaims,
        providerMcpServers,
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.plan_recipe_run": {
      const store = getNativeStore(input);
      return store.planRecipeRun({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        recipeId: stringField(toolInput, "recipeId"),
        slug: stringField(toolInput, "slug"),
        versionId: stringField(toolInput, "versionId"),
        paramValues: optionalRecordField(toolInput, "paramValues"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.delegate_task": {
      const store = getNativeStore(input);
      return await delegateTaskViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        instructions: requireStringField(toolInput, "instructions", input.tool.name),
        source: stringField(toolInput, "source"),
        runId: stringField(toolInput, "runId"),
        assignedActorId: stringField(toolInput, "assignedActorId"),
        assignedSurface: stringField(toolInput, "assignedSurface") as AgentSurface | undefined,
        providerAdapter: stringField(toolInput, "providerAdapter"),
        laneRole: stringField(toolInput, "laneRole"),
        fleetCategory: stringField(toolInput, "fleetCategory"),
        targetToolName: stringField(toolInput, "targetToolName"),
        targetRecipeId: stringField(toolInput, "targetRecipeId"),
        targetWorkflowId: stringField(toolInput, "targetWorkflowId"),
        context: optionalRecordField(toolInput, "context"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        requiresApproval: booleanField(toolInput, "requiresApproval"),
        approvalReason: stringField(toolInput, "approvalReason"),
        metadata: optionalRecordField(toolInput, "metadata"),
        laneClaims: stringArrayField(toolInput, "laneClaims"),
        dependsOn: stringArrayField(toolInput, "dependsOn")
      });
    }
    case "hub.delegate_batch": {
      const store = getNativeStore(input);
      const items = recordArrayField(toolInput, "items");
      if (!items) throw new Error(`${input.tool.name} requires items.`);
      return await delegateBatchViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        runId: stringField(toolInput, "runId"),
        contextSnapshotId: stringField(toolInput, "contextSnapshotId"),
        fanOutGroupId: stringField(toolInput, "fanOutGroupId"),
        joinPolicy: stringField(toolInput, "joinPolicy") as JoinPolicy | undefined,
        requireFleetVerification: booleanField(toolInput, "requireFleetVerification"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        items: items.map((item) => ({
          instructions: requireStringField(item, "instructions", input.tool.name),
          source: stringField(item, "source"),
          assignedActorId: stringField(item, "assignedActorId"),
          assignedSurface: stringField(item, "assignedSurface") as AgentSurface | undefined,
          providerAdapter: stringField(item, "providerAdapter"),
          laneRole: stringField(item, "laneRole"),
          fleetCategory: stringField(item, "fleetCategory"),
          targetToolName: stringField(item, "targetToolName"),
          targetRecipeId: stringField(item, "targetRecipeId"),
          targetWorkflowId: stringField(item, "targetWorkflowId"),
          context: optionalRecordField(item, "context"),
          sourceReceiptIds: stringArrayField(item, "sourceReceiptIds"),
          requiresApproval: booleanField(item, "requiresApproval"),
          approvalReason: stringField(item, "approvalReason"),
          metadata: optionalRecordField(item, "metadata"),
          laneClaims: stringArrayField(item, "laneClaims"),
          dependsOn: stringArrayField(item, "dependsOn")
        })),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.join_fanout": {
      const store = getNativeStore(input);
      const requireFleetVerification = booleanField(toolInput, "requireFleetVerification");
      return store.joinFanout({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        runId: requireStringField(toolInput, "runId", input.tool.name),
        fanOutGroupId: requireStringField(toolInput, "fanOutGroupId", input.tool.name),
        joinPolicy: (stringField(toolInput, "joinPolicy") as JoinPolicy | undefined) ?? "all",
        ...(requireFleetVerification === undefined ? {} : { requireFleetVerification }),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    case "hub.complete_workflow_task": {
      const store = getNativeStore(input);
      const taskId = requireStringField(toolInput, "taskId", input.tool.name);
      // Direct (non-point) completion: prime the task's delegation messages through the keyed
      // read on backends that support it (Supabase), so the blocking-questions guard evaluates
      // real rows instead of an empty windowed projection (the original B-2 no-op class).
      const dialoguePrimer = (store as {
        primeWorkflowTaskDialogue?: (primeInput: { workspaceId: string; projectId?: string; actorId: string; taskId: string }) => Promise<void>;
      }).primeWorkflowTaskDialogue;
      if (typeof dialoguePrimer === "function") {
        await dialoguePrimer.call(store, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          actorId: input.actorId,
          taskId
        });
      }
      return store.completeWorkflowTask({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        taskId,
        claimToken: stringField(toolInput, "claimToken"),
        status: stringField(toolInput, "status") as Extract<WorkflowTaskStatus, "succeeded" | "failed" | "blocked"> | undefined,
        safeResult: optionalRecordField(toolInput, "safeResult"),
        error: stringField(toolInput, "error"),
        messagesFacetVerified: typeof dialoguePrimer === "function" ? true : undefined
      });
    }
    case "hub.cancel_workflow_task": {
      const store = getNativeStore(input);
      return store.cancelWorkflowTask({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        taskId: requireStringField(toolInput, "taskId", input.tool.name),
        claimToken: stringField(toolInput, "claimToken"),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.claim_workflow_task": {
      const store = getNativeStore(input);
      return claimWorkflowTaskViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        taskId: requireStringField(toolInput, "taskId", input.tool.name),
        leaseSeconds: positiveIntegerField(toolInput, "leaseSeconds", input.tool.name)
      });
    }
    case "hub.create_workflow_schedule": {
      const store = getNativeStore(input);
      const targetKind = (stringField(toolInput, "targetKind") as WorkflowScheduleTargetKind | undefined) ?? "recipe";
      const scheduleScope = stringField(toolInput, "scope") ?? "project";
      if (scheduleScope !== "project" && scheduleScope !== "workspace") {
        throw new Error(`${input.tool.name} scope must be project or workspace.`);
      }
      if (targetKind === "janitor" && scheduleScope !== "workspace") {
        throw new Error(`${input.tool.name} janitor schedules require scope=workspace.`);
      }
      if (targetKind !== "janitor" && scheduleScope === "workspace") {
        throw new Error(`${input.tool.name} scope=workspace is reserved for janitor schedules.`);
      }
      // An idempotent replay echoes the stored row, which may hold a live run claim token.
      return workflowScheduleResultForCaller(store.createWorkflowSchedule({
        workspaceId: input.workspaceId,
        projectId: scheduleScope === "workspace" ? undefined : input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        name: requireStringField(toolInput, "name", input.tool.name),
        description: stringField(toolInput, "description"),
        targetKind,
        targetRecipeId: stringField(toolInput, "targetRecipeId"),
        targetRecipeSlug: stringField(toolInput, "targetRecipeSlug"),
        targetToolName: stringField(toolInput, "targetToolName"),
        targetWorkflowId: stringField(toolInput, "targetWorkflowId"),
        targetOperationId: stringField(toolInput, "targetOperationId"),
        paramValues: optionalRecordField(toolInput, "paramValues"),
        toolInput: optionalRecordField(toolInput, "toolInput"),
        intervalMinutes: positiveIntegerField(toolInput, "intervalMinutes", input.tool.name),
        timezone: stringField(toolInput, "timezone"),
        nextRunAt: requireStringField(toolInput, "nextRunAt", input.tool.name),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      }));
    }
    case "hub.pause_workflow_schedule": {
      const store = getNativeStore(input);
      // The result echoes the stored row; a run claim token never leaves with it.
      return workflowScheduleResultForCaller(store.pauseWorkflowSchedule({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        scheduleId: requireStringField(toolInput, "scheduleId", input.tool.name),
        paused: booleanField(toolInput, "paused")
      }));
    }
    case "hub.run_workflow_schedule_now": {
      const store = getNativeStore(input);
      return workflowScheduleResultForCaller(await runWorkflowScheduleNowViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        scheduleId: requireStringField(toolInput, "scheduleId", input.tool.name),
        dueAt: stringField(toolInput, "dueAt"),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      }));
    }
    case "hub.run_due_workflow_schedules": {
      const store = getNativeStore(input);
      return workflowSchedulesDueResultForCaller(await runDueWorkflowSchedulesViaStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        now: stringField(toolInput, "now")
      }));
    }
    case "hub.reconcile_delegation": {
      const store = getNativeStore(input);
      return reconcileFlywheelOnStore(store, {
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        apply: booleanField(toolInput, "apply"),
        now: stringField(toolInput, "now")
      });
    }
    case "hub.create_compaction_artifact": {
      const store = getNativeStore(input);
      return store.createCompactionArtifact({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        kind: (stringField(toolInput, "kind") as CompactionArtifactKind | undefined) ?? "run-summary",
        title: requireStringField(toolInput, "title", input.tool.name),
        summary: requireStringField(toolInput, "summary", input.tool.name),
        sessionId: stringField(toolInput, "sessionId") ?? input.sessionId,
        runId: stringField(toolInput, "runId"),
        sourceRunId: stringField(toolInput, "sourceRunId"),
        sourceEventIds: stringArrayField(toolInput, "sourceEventIds"),
        sourceReceiptIds: stringArrayField(toolInput, "sourceReceiptIds"),
        content: optionalRecordField(toolInput, "content"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.ask_delegation_question": {
      const store = getNativeStore(input);
      const blocking = toolInput.blocking;
      if (blocking !== undefined && typeof blocking !== "boolean") {
        throw new Error(`${input.tool.name} blocking must be a boolean.`);
      }
      return store.askDelegationQuestion({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        taskId: requireStringField(toolInput, "taskId", input.tool.name),
        body: requireOneStringField(toolInput, ["body", "question"], input.tool.name),
        options: stringArrayField(toolInput, "options"),
        proposedDefault: stringField(toolInput, "proposedDefault"),
        blocking,
        ttlMinutes: numberField(toolInput, "ttlMinutes"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.answer_delegation_question": {
      const store = getNativeStore(input);
      return store.answerDelegationQuestion({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        messageId: requireStringField(toolInput, "messageId", input.tool.name),
        answer: requireStringField(toolInput, "answer", input.tool.name),
        decidedBy: stringField(toolInput, "decidedBy"),
        ownerOverride: booleanField(toolInput, "ownerOverride"),
        reason: stringField(toolInput, "reason")
      });
    }
    case "hub.advise_delegation": {
      const store = getNativeStore(input);
      return store.issueDelegationGuidance({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        taskId: requireStringField(toolInput, "taskId", input.tool.name),
        body: requireOneStringField(toolInput, ["body", "guidance"], input.tool.name),
        decidedBy: stringField(toolInput, "decidedBy"),
        idempotencyKey: stringField(toolInput, "idempotencyKey"),
        metadata: optionalRecordField(toolInput, "metadata")
      });
    }
    case "hub.acknowledge_delegation_guidance": {
      const store = getNativeStore(input);
      return store.acknowledgeDelegationGuidance({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        messageId: requireStringField(toolInput, "messageId", input.tool.name),
        note: stringField(toolInput, "note")
      });
    }
    case "hub.note_delegation_progress": {
      const store = getNativeStore(input);
      return store.noteDelegationProgress({
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        actorId: input.actorId,
        surface: agentSurfaceField(toolInput, "surface", input.surface),
        taskId: requireStringField(toolInput, "taskId", input.tool.name),
        note: requireStringField(toolInput, "note", input.tool.name),
        idempotencyKey: stringField(toolInput, "idempotencyKey")
      });
    }
    default:
      return undefined;
  }
}
