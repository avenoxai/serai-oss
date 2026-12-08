import { CliInputError } from "../cli-problem.js";
import { hostFlowlyPathOptions } from "../skill-roots.js";
import { homedir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  buildWarRoomSnapshot,
  contextReadRequirementsForCliCommand,
  enforceContextReadRequirements,
  reapWorkflowRunsOnStore,
  redactWarRoomSnapshotForViewer,
  resolveActorAccess,
  resolveResourceViewer,
  runDueWorkflowSchedulesViaStore,
  runWorkflowScheduleNowViaStore,
  workflowScheduleForListing,
  describeWorkflowTaskRecovery,
  readWorkflowScheduleLease,
  workflowScheduleResultForCaller,
  workflowSchedulesDueResultForCaller,
  type HubStore,
  type UUID
} from "@serai/core";
import { detectOnboardSurfaces, parseConnectSurfaces } from "../onboard.js";
import { inspectWiring, type WiringReport } from "../wire.js";
import {
  assertCompactionArtifactKind,
  assertRisk,
  assertRunEventKind,
  assertRunStatus,
  assertSensitivity,
  assertSurface,
  assertWarRoomEventType,
  assertWorkflowLiveKind,
  assertWorkflowLiveStatus,
  assertWorkflowScheduleStatus,
  assertWorkflowScheduleTargetKind,
  parseOptionalListLimit,
  parseCsv,
  parseMaybeJson,
  parseMetadata,
  parseRecordPayload
} from "../cli-validators.js";
import { workflowScheduleStatuses } from "../cli-enums.js";
import { surfaceFlagWasProvided } from "../dispatch/helpers.js";
import { readRunTimelinePage, type RunTimelineReadScope } from "../run-timeline-read.js";

const SCHEDULES_LIST_NEGATIVE_LIMIT_ERROR = "schedules-list --limit must be a non-negative integer.";

export interface RunsCommandInput {
  command: string;
  flags: Record<string, unknown>;
  /** Parsed provenance for optional timeline filters; legacy direct callers supply their own flags. */
  surfaceProvided?: boolean;
  runtimeStore: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
  argv: readonly string[];
  invokeGovernedTool: (toolName: string, toolInput: Record<string, unknown>) => Promise<unknown>;
  withDoctorHubRoundTrip: (wiring: WiringReport, ctx: { workspaceId: UUID; projectId?: UUID; actorId?: UUID; hermesHome?: string }) => Promise<WiringReport>;
}

export async function handleRunsCommand(input: RunsCommandInput): Promise<unknown> {
  const { command, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const argv = input.argv;
  if (["run-start", "run-event", "run-finish", "run-fail", "run-cancel"].includes(command)) {
    const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
    if (!access.permissions.includes("write")) {
      throw new Error(`Actor ${actorId} requires write permission to execute ${command}.`);
    }
  }
  if (command === "runs") {
        return {
          runs: runtimeStore.listRuns({
            workspaceId,
            projectId,
            actorId,
            sessionId: flags.session ? String(flags.session) : undefined,
            surface: flags.surface ? assertSurface(String(flags.surface)) : undefined,
            status: flags.runStatus ? assertRunStatus(String(flags.runStatus)) : undefined,
            limit: parseOptionalListLimit(flags.limit)
          })
        };

  }

  if (command === "runs:reap") {
        const olderThanHoursRaw = flags.olderThanHours === undefined
          ? undefined
          : String(flags.olderThanHours);
        // Plain decimal only. `Number()` also reads hex, exponent and space-padded spellings, so a
        // value such as `0x10` would set a threshold the operator did not write.
        const olderThanHours = olderThanHoursRaw === undefined
          ? undefined
          : /^[0-9]+(?:\.[0-9]+)?$/.test(olderThanHoursRaw)
            ? Number(olderThanHoursRaw)
            : Number.NaN;
        if (olderThanHours !== undefined && (!Number.isFinite(olderThanHours) || olderThanHours < 0)) {
          throw new Error("runs reap requires --olderThanHours to be a non-negative number when provided.");
        }
        const abandonStalled = flags.abandonStalled === true;
        if (abandonStalled && olderThanHours === undefined) {
          throw new Error("runs reap --abandonStalled requires --olderThanHours to bound what counts as stalled.");
        }
        return reapWorkflowRunsOnStore(runtimeStore, {
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          olderThanHours,
          abandonStalled,
          dryRun: flags.dryRun === true
        });
      }


  if (command === "run-start") {
        return runtimeStore.startRun({
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          sessionId: flags.session ? String(flags.session) : undefined,
          title: flags.title ? String(flags.title) : flags.name ? String(flags.name) : undefined,
          task: flags.task ? String(flags.task) : flags.subject ? String(flags.subject) : undefined,
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
          safeSummary: parseRecordPayload(flags.input, "--input"),
          contextSnapshotId: flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined,
          contractHash: flags.contractHash ? String(flags.contractHash) : undefined,
          stateHash: flags.stateHash ? String(flags.stateHash) : undefined,
          metadata: parseMetadata(flags.metadata)
        });

  }

  if (command === "run-event") {
        if (!flags.runId) throw new Error("run-event requires --runId.");
        if (!flags.runEvent) throw new Error("run-event requires --runEvent.");
        const riskProvided = argv.some((arg) => arg === "--risk" || arg.startsWith("--risk="));
        return {
          event: runtimeStore.recordRunEvent({
            workspaceId,
            projectId,
            runId: String(flags.runId),
            actorId,
            surface: assertSurface(String(flags.surface)),
            sessionId: flags.session ? String(flags.session) : undefined,
            eventType: assertRunEventKind(String(flags.runEvent)),
            status: flags.runStatus ? assertRunStatus(String(flags.runStatus)) : undefined,
            title: flags.title ? String(flags.title) : flags.summary ? String(flags.summary) : undefined,
            safePayload: parseRecordPayload(flags.input, "--input"),
            payloadRef: flags.payloadRef ? String(flags.payloadRef) : undefined,
            risk: riskProvided ? assertRisk(String(flags.risk)) : undefined,
            sensitivity: flags.sensitivity ? assertSensitivity(String(flags.sensitivity)) : undefined,
            toolName: flags.tool ? String(flags.tool) : undefined,
            receiptId: flags.receiptId ? String(flags.receiptId) : undefined,
            approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
            policyDecisionEventId: flags.policyDecisionEventId ? String(flags.policyDecisionEventId) : undefined,
            hookEventId: flags.hookEventId ? String(flags.hookEventId) : undefined,
            warRoomEventId: flags.warRoomEventId ? String(flags.warRoomEventId) : undefined,
            contextSnapshotId: flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined,
            contractHash: flags.contractHash ? String(flags.contractHash) : undefined,
            stateHash: flags.stateHash ? String(flags.stateHash) : undefined,
            idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
            metadata: parseMetadata(flags.metadata)
          })
        };
      }


  if (command === "run-timeline") {
        // The scope shared by the page and by the --afterEvent lookup, so the cursor is resolved
        // against exactly the rows this read can return.
        const timelineScope: RunTimelineReadScope = {
          workspaceId,
          projectId,
          runId: flags.runId ? String(flags.runId) : undefined,
          actorId: flags.actor ? actorId : undefined,
          sessionId: flags.runId ? undefined : flags.session ? String(flags.session) : undefined,
          // The invoking surface resolves the caller's identity, but only an explicit flag
          // narrows an audit read. Otherwise another surface's known run looks empty.
          surface: input.surfaceProvided !== false && flags.surface ? assertSurface(String(flags.surface)) : undefined
        };
        return readRunTimelinePage(runtimeStore, timelineScope, {
          sinceSequence: typeof flags.sinceSequence === "number" ? flags.sinceSequence : undefined,
          afterEventId: flags.afterEvent ? String(flags.afterEvent) : undefined,
          limit: typeof flags.limit === "number" ? flags.limit : undefined
        });

  }

  if (command === "policy-timeline") {
        return {
          timeline: runtimeStore.getPolicyTimeline({
            workspaceId,
            projectId,
            runId: flags.runId ? String(flags.runId) : undefined,
            actorId: flags.actor ? actorId : undefined,
            sessionId: flags.session ? String(flags.session) : undefined,
            surface: input.surfaceProvided !== false && flags.surface ? assertSurface(String(flags.surface)) : undefined,
            limit: typeof flags.limit === "number" ? flags.limit : undefined
          })
        };

  }

  if (command === "diagnostics") {
        if (flags.redaction && String(flags.redaction) !== "support_safe") {
          throw new Error("diagnostics only supports --redaction support_safe.");
        }
        const home = flags.homeDir ? String(flags.homeDir) : homedir();
        const surfacesArg = flags.surfaces
          ? String(flags.surfaces)
          : surfaceFlagWasProvided()
            ? String(flags.surface)
            : undefined;
        const targetSurfaces = parseConnectSurfaces(surfacesArg, detectOnboardSurfaces(home, hostFlowlyPathOptions(flags.homeDir)));
        const doctor = await input.withDoctorHubRoundTrip(inspectWiring(home, targetSurfaces, hostFlowlyPathOptions(flags.homeDir)), {
          workspaceId,
          projectId,
          actorId,
          hermesHome: hostFlowlyPathOptions(flags.homeDir).hermesHome
        });
        const result = runtimeStore.createDiagnosticsBundle({
          workspaceId,
          projectId,
          runId: flags.runId ? String(flags.runId) : undefined,
          actorId,
          sessionId: flags.session ? String(flags.session) : undefined,
          surface: flags.surface ? assertSurface(String(flags.surface)) : undefined,
          createdBy: actorId,
          redactionPolicy: "support_safe",
          doctor,
          configRedacted: {
            homeDir: home,
            surfaces: doctor.surfaces.map((surface) => ({
              surface: surface.surface,
              wired: surface.wired,
              missing: surface.missing,
              restartRequired: surface.restartRequired,
              restartHint: surface.restartHint
            }))
          },
          packageVersions: {
            node: process.version,
            platform: process.platform
          },
          deployment: {
            gitSha: process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.SERAI_DEPLOY_SHA ?? process.env.GIT_SHA
          },
          limit: typeof flags.limit === "number" ? flags.limit : undefined
        });
        if (flags.bundle) {
          const bundlePath = flags.path
            ? String(flags.path)
            : join(process.cwd(), ".serai", "diagnostics", `${result.bundle.id}.json`);
          mkdirSync(dirname(bundlePath), { recursive: true });
          writeFileSync(bundlePath, `${JSON.stringify(result.bundle, null, 2)}\n`, "utf8");
          return { ...result, bundlePath };
        }
        return result;
      }


  if (["run-finish", "run-fail", "run-cancel"].includes(command)) {
        if (!flags.runId) throw new Error(`${command} requires --runId.`);
        const input = {
          workspaceId,
          projectId,
          runId: String(flags.runId),
          actorId,
          surface: assertSurface(String(flags.surface)),
          sessionId: flags.session ? String(flags.session) : undefined,
          summary: flags.summary ? String(flags.summary) : flags.content ? String(flags.content) : undefined,
          safeSummary: parseRecordPayload(flags.input, "--input"),
          receiptId: flags.receiptId ? String(flags.receiptId) : undefined,
          approvalId: flags.approvalId ? String(flags.approvalId) : undefined,
          contextSnapshotId: flags.contextSnapshotId ? String(flags.contextSnapshotId) : undefined,
          contractHash: flags.contractHash ? String(flags.contractHash) : undefined,
          stateHash: flags.stateHash ? String(flags.stateHash) : undefined,
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
          metadata: parseMetadata(flags.metadata)
        };
        if (command === "run-fail") return runtimeStore.failRun(input);
        if (command === "run-cancel") return runtimeStore.cancelRun(input);
        return runtimeStore.finishRun(input);
      }


  if (command === "load") {
        const requirements = contextReadRequirementsForCliCommand("load", { resourceKind: flags.resourceKind })!;
        const originBackend = (runtimeStore as HubStore & { readSourceBackendKind?: HubStore["capabilities"]["backendKind"] })
          .readSourceBackendKind ?? runtimeStore.capabilities.backendKind;
        const hydration = enforceContextReadRequirements(runtimeStore.snapshot(), requirements, originBackend, { workspaceId, projectId });
        const result = runtimeStore.loadSources({
          workspaceId,
          projectId,
          actorId,
          source: flags.source ? String(flags.source) : flags.resourceId ? String(flags.resourceId) : undefined,
          kinds: parseCsv(flags.resourceKind) as any,
          limit: parseOptionalListLimit(flags.limit)
        });
        return { ...result, hydration, ...(hydration.status === "degraded" ? { degraded: true } : {}) };
      }


  if (["schedules", "schedules-list", "schedules:list"].includes(command)) {
        if (Number(flags.limit) < 0) throw new Error(SCHEDULES_LIST_NEGATIVE_LIMIT_ERROR);
        // Loaded here, not at module scope: every run/schedule verb imports this handler, and the
        // delegation handler drags the fleet supervisor graph in with it.
        const { actorMayReadCliDelegation } = await import("./delegation.js");
        const snapshot = runtimeStore.snapshot();
        const limit = Number.isFinite(Number(flags.limit)) ? parseOptionalListLimit(flags.limit) : undefined;
        return {
          // A listing never carries a schedule's run claim token, whoever asks.
          schedules: runtimeStore.listWorkflowSchedules({
            workspaceId,
            projectId,
            status: workflowScheduleStatuses.includes(String(flags.status) as "active" | "paused" | "archived")
              ? assertWorkflowScheduleStatus(String(flags.status))
              : undefined,
            limit
          }).map((schedule) => ({ ...workflowScheduleForListing(schedule), lease: readWorkflowScheduleLease(schedule, { capabilities: runtimeStore.capabilities }) })),
          tasks: snapshot.workflowTasks
            .filter((item) => item.workspaceId === workspaceId && (!projectId || !item.projectId || item.projectId === projectId))
            .filter((item) => actorMayReadCliDelegation(snapshot, { workspaceId, actorId }, item))
            .slice(0, limit)
            .map((task) => ({ ...task, recovery: describeWorkflowTaskRecovery(snapshot, task, { capabilities: runtimeStore.capabilities }) }))
        };
      }


  if (["schedules-create", "schedules:create"].includes(command)) {
        const targetKind = assertWorkflowScheduleTargetKind(String(flags.targetKind));
        if (!flags.nextRunAt) throw new Error("schedules create requires --nextRunAt.");
        const scheduleScope = flags.scope === undefined ? undefined : String(flags.scope);
        if (scheduleScope !== undefined && scheduleScope !== "project" && scheduleScope !== "workspace") {
          throw new Error("schedules create --scope must be project or workspace.");
        }
        if (targetKind === "janitor" && scheduleScope !== "workspace") {
          throw new Error("schedules create --targetKind janitor requires explicit --scope workspace.");
        }
        if (targetKind !== "janitor" && scheduleScope === "workspace") {
          throw new Error("schedules create --scope workspace is reserved for janitor schedules.");
        }
        const targetRecipe = flags.targetRecipe ? String(flags.targetRecipe) : flags.resourceId ? String(flags.resourceId) : flags.slug ? String(flags.slug) : flags.name ? String(flags.name) : undefined;
        const scheduleInput = {
          surface: assertSurface(String(flags.surface)),
          name: flags.title ? String(flags.title) : flags.name ? String(flags.name) : "Agent schedule",
          description: flags.description ? String(flags.description) : undefined,
          targetKind,
          targetRecipeId: targetKind === "recipe" ? targetRecipe : undefined,
          targetRecipeSlug: targetKind === "recipe" ? targetRecipe : undefined,
          targetToolName: targetKind === "tool" ? flags.targetToolName ? String(flags.targetToolName) : flags.tool ? String(flags.tool) : undefined : undefined,
          targetWorkflowId: targetKind === "workflow" ? flags.targetWorkflow ? String(flags.targetWorkflow) : flags.resourceId ? String(flags.resourceId) : undefined : undefined,
          targetOperationId: targetKind === "operation" ? flags.targetOperation ? String(flags.targetOperation) : flags.resourceId ? String(flags.resourceId) : undefined : undefined,
          paramValues: parseRecordPayload(flags.input, "--input"),
          toolInput: parseRecordPayload(flags.config, "--config"),
          // Presence, not truthiness: a parsed `--intervalMinutes 0` is the number 0, and dropping it
          // here would create a one-shot schedule instead of reaching the interval refusal.
          intervalMinutes: flags.intervalMinutes === undefined || flags.intervalMinutes === null
            ? undefined
            : Number(flags.intervalMinutes),
          timezone: flags.timezone ? String(flags.timezone) : undefined,
          nextRunAt: String(flags.nextRunAt),
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
          metadata: parseMetadata(flags.metadata)
        };
        if (targetKind === "janitor") {
          if (!projectId) {
            throw new Error(
              "Workspace janitor schedule activation requires a bound project approval context; use --scope workspace from a Serai project, not --global."
            );
          }
          return input.invokeGovernedTool("hub.create_workflow_schedule", {
            ...scheduleInput,
            scope: "workspace"
          });
        }
        // An idempotent replay echoes the stored row, which may hold a live run claim token.
        return workflowScheduleResultForCaller(runtimeStore.createWorkflowSchedule({
          workspaceId,
          projectId,
          actorId,
          ...scheduleInput
        }));
      }


  if (["schedules-pause", "schedules:pause"].includes(command)) {
        const scheduleId = flags.scheduleId ? String(flags.scheduleId) : flags.resourceId ? String(flags.resourceId) : "";
        if (!scheduleId) throw new Error("schedules pause requires --scheduleId or --resourceId.");
        const terminator = input.argv.indexOf("--");
        const flagArgv = terminator < 0 ? input.argv : input.argv.slice(0, terminator);
        const statusWasProvided = flagArgv.some((argument) => argument === "--status" || argument.startsWith("--status="));
        const status = statusWasProvided ? String(flags.status) : "paused";
        if (status !== "active" && status !== "paused") {
          throw new CliInputError(`Unknown schedule pause status "${status}". Expected one of: active, paused`);
        }
        // The result echoes the stored row; a run claim token never leaves with it.
        return workflowScheduleResultForCaller(runtimeStore.pauseWorkflowSchedule({
          workspaceId,
          projectId,
          actorId,
          scheduleId,
          paused: status === "paused"
        }));
      }


  if (["schedules-run-now", "schedules:run-now"].includes(command)) {
        const scheduleId = flags.scheduleId ? String(flags.scheduleId) : flags.resourceId ? String(flags.resourceId) : "";
        if (!scheduleId) throw new Error("schedules run-now requires --scheduleId or --resourceId.");
        return workflowScheduleResultForCaller(await runWorkflowScheduleNowViaStore(runtimeStore, {
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          scheduleId,
          dueAt: flags.nextRunAt ? String(flags.nextRunAt) : undefined,
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined
        }));
      }


  if (["schedules-due", "schedules:due"].includes(command)) {
        return workflowSchedulesDueResultForCaller(await runDueWorkflowSchedulesViaStore(runtimeStore, {
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          now: flags.nextRunAt ? String(flags.nextRunAt) : undefined
        }));
      }


  if (command === "compaction-artifact") {
        const sourceReceiptIds = parseCsv(flags.sourceReceipt) ?? [];
        if (sourceReceiptIds.length === 0) {
          throw new Error("compaction-artifact requires --sourceReceipt with at least one source receipt id.");
        }
        return runtimeStore.createCompactionArtifact({
          workspaceId,
          projectId,
          actorId,
          surface: assertSurface(String(flags.surface)),
          kind: assertCompactionArtifactKind(String(flags.artifactKind)),
          title: flags.title ? String(flags.title) : flags.name ? String(flags.name) : "Compaction artifact",
          summary: flags.summary ? String(flags.summary) : flags.subject ? String(flags.subject) : "Agent-created compaction artifact.",
          sessionId: flags.session ? String(flags.session) : undefined,
          runId: flags.runId ? String(flags.runId) : undefined,
          sourceRunId: flags.sourceRunId ? String(flags.sourceRunId) : flags.runId ? String(flags.runId) : undefined,
          sourceEventIds: parseCsv(flags.sourceEventIds) ?? [],
          sourceReceiptIds,
          content: flags.input ? parseRecordPayload(flags.input, "--input") : flags.content ? { text: String(flags.content) } : undefined,
          idempotencyKey: flags.idempotencyKey ? String(flags.idempotencyKey) : undefined,
          metadata: parseMetadata(flags.metadata)
        });
      }


  if (command === "war-room-emit") {
        if (!projectId) throw new Error("war-room-emit requires project scope. Omit --global and pass --project.");
        const eventType = flags.warEventType ? String(flags.warEventType) : undefined;
        const title = flags.title ? String(flags.title) : flags.subject ? String(flags.subject) : undefined;
        if (!eventType || !title) throw new Error("war-room-emit requires --warEventType and --title.");
        const liveItemKind = flags.liveItemKind ? assertWorkflowLiveKind(String(flags.liveItemKind)) : undefined;
        const liveItemStatus = flags.liveItemStatus ? assertWorkflowLiveStatus(String(flags.liveItemStatus)) : undefined;
        const liveItem =
          liveItemKind && liveItemStatus
            ? {
                id: flags.resourceId ? String(flags.resourceId) : undefined,
                kind: liveItemKind,
                status: liveItemStatus,
                title
              }
            : undefined;
        const idempotencyKey = flags.idempotencyKey ? String(flags.idempotencyKey) : undefined;
        const idempotent = idempotencyKey
          ? runtimeStore.snapshot().warRoomEvents.some((event) => event.workspaceId === workspaceId && event.projectId === projectId && event.idempotencyKey === idempotencyKey)
          : false;
        const riskProvided = argv.some((arg) => arg === "--risk" || arg.startsWith("--risk="));
        return {
          ...runtimeStore.emitWarRoomEvent({
          workspaceId,
          projectId,
          actorId,
          sessionId: flags.session ? String(flags.session) : undefined,
          eventType: assertWarRoomEventType(eventType),
          surface: assertSurface(String(flags.surface)),
          title,
          safePayload: flags.input ? (parseMaybeJson(String(flags.input)) as Record<string, unknown>) : undefined,
          risk: riskProvided ? assertRisk(String(flags.risk)) : undefined,
          receiptId: flags.receiptId ? String(flags.receiptId) : undefined,
          payloadRef: flags.payloadRef ? String(flags.payloadRef) : undefined,
          idempotencyKey,
          liveItem
          }),
          idempotent
        };
      }


  if (command === "war-room-snapshot") {
        if (!projectId) throw new Error("war-room-snapshot requires project scope. Omit --global and pass --project.");
        const dataset = runtimeStore.snapshot();
        const snapshot = buildWarRoomSnapshot(dataset, {
          workspaceId,
          projectId,
          sinceSequence: flags.sinceSequence !== undefined ? Number(flags.sinceSequence) : undefined,
          maxEvents: flags.maxEvents !== undefined ? Number(flags.maxEvents) : undefined
        });
        const viewer = resolveResourceViewer(dataset, workspaceId, actorId, { projectId });
        return redactWarRoomSnapshotForViewer(snapshot, viewer, { grants: dataset.resourceShareGrants });
      }


  throw new Error(`Unsupported runs command: ${command}`);
}
