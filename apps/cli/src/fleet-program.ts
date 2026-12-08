import {
  fleetVerificationSatisfied,
  hashProgramCallSpec,
  type ConductorJournalEntry,
  type ProgramCallCache,
  type ProgramCallRecord
} from "@serai/core";
import type { JoinPolicy } from "@serai/core";

import {
  assertProgramReportData,
  FleetProgramSpecError,
  normalizeProgramLaneSpec,
  type FleetProgramContext,
  type FleetProgramDelegationBinding,
  type FleetProgramDelegationSeed,
  type FleetProgramHooks,
  type FleetProgramIntegrateOptions,
  type FleetProgramIntegrateResult,
  type FleetProgramLaneResult,
  type FleetProgramLaneSpec,
  type FleetProgramModule,
  type NormalizedProgramLaneSpec
} from "./fleet-program-contract.js";

export interface RunFleetProgramInput {
  module: FleetProgramModule;
  programPath: string;
  hooks: FleetProgramHooks;
  cache: ProgramCallCache;
  group: { fanOutGroupId: string; workspaceId: string; projectId?: string; actorId: string };
  budget: { recommendedMaxConcurrent: number; profile: string };
  args?: unknown;
  repoRoot: string;
  baseCommit: string;
  worktreePathForLane: (laneId: string) => string | undefined;
  defaults?: { category?: string; assignedActor?: string };
  onLog?: (line: string) => void;
  /**
   * Parent run of an earlier delegation in this group (from the manifest).
   * Seeds integrate()'s join target so a resume where every lane call replays
   * from cache still runs join verification instead of silently skipping it.
   */
  parentRunId?: string;
}

export interface RunFleetProgramResult {
  outcome: "completed" | "escalated";
  escalationReason?: string;
}

type CallKind = "lane" | "gate" | "report" | "integrate";
type ProgramCallJournalEntry = Extract<ConductorJournalEntry, { kind: "program-call" }>;
type CachedCall<T> =
  | { kind: "miss" }
  | { kind: "finished"; result: T }
  | { kind: "errored"; error: string }
  | { kind: "started-lane"; record: ProgramCallRecord };

interface PendingDelegation {
  seed: FleetProgramDelegationSeed;
  resolve: (binding: FleetProgramDelegationBinding) => void;
  reject: (error: unknown) => void;
}

interface ResolvedIntegrateOptions {
  order: "completion";
  conflict: "escalate";
  join: boolean;
  joinPolicy: JoinPolicy;
  lanes: string[];
  reviews: Array<{ executorLaneId: string; reviewerLaneId: string }>;
  custom?: { command: string; timeoutMinutes: number };
}

const FULL_COMMIT_SHA = /^[a-f0-9]{40}$/i;
const MAX_PINNED_LANE_COMMITS = 256;

export async function runFleetProgram(input: RunFleetProgramInput): Promise<RunFleetProgramResult> {
  const log = input.onLog ?? ((line: string) => process.stderr.write(`${line}\n`));
  const hooks = input.hooks;
  let nextIndex = 0;
  let drifted = false;
  let currentPhase: string | undefined;
  let parentRunId: string | undefined = input.parentRunId;
  let escalationReason: string | undefined;
  let escalatedEventApplied = false;
  let escalationDelivered = false;
  const declaredJoinPolicy = input.module.meta?.joinPolicy ?? "all";
  const declaredMutation = input.module.meta?.mutation ?? "none";
  const seenLaneIds = new Set<string>();
  const laneResults = new Map<string, FleetProgramLaneResult>();
  const pendingDelegations: PendingDelegation[] = [];
  let delegationFlushScheduled = false;

  const journal = (entry: Omit<ProgramCallJournalEntry, "v" | "at">) => {
    hooks.journal({ v: 1, at: hooks.now(), ...entry });
  };

  const journalStarted = (input: {
    callIndex: number;
    callKind: CallKind;
    specHash: string;
    laneId?: string;
    taskId?: string;
  }) => {
    journal({
      kind: "program-call",
      callIndex: input.callIndex,
      callKind: input.callKind,
      specHash: input.specHash,
      status: "started",
      ...(input.laneId ? { laneId: input.laneId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {})
    });
  };

  const journalFinished = (input: {
    callIndex: number;
    callKind: CallKind;
    specHash: string;
    laneId?: string;
    taskId?: string;
    result?: unknown;
    error?: string;
  }) => {
    journal({
      kind: "program-call",
      callIndex: input.callIndex,
      callKind: input.callKind,
      specHash: input.specHash,
      status: "finished",
      ...(input.laneId ? { laneId: input.laneId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.result !== undefined ? { result: input.result } : {}),
      ...(input.error ? { error: input.error } : {})
    });
  };

  const cachedCall = <T>(callIndex: number, callKind: CallKind, specHash: string): CachedCall<T> => {
    const record = input.cache.calls.get(callIndex);
    if (!record || drifted) return { kind: "miss" };
    if (record.callKind !== callKind || record.specHash !== specHash) {
      drifted = true;
      log(
        `program cache drift at call ${callIndex}: expected ${callKind}/${specHash}, saw ${record.callKind}/${record.specHash}; ignoring this and later cached calls`
      );
      return { kind: "miss" };
    }
    if (record.finished) {
      if (record.error) return { kind: "errored", error: record.error };
      return { kind: "finished", result: record.result as T };
    }
    if (callKind === "lane" && record.started && record.taskId) return { kind: "started-lane", record };
    return { kind: "miss" };
  };

  const flushDelegations = async (batch: PendingDelegation[]) => {
    try {
      const delegated = await hooks.delegateLanes(batch.map((item) => item.seed), declaredJoinPolicy);
      if (!parentRunId && delegated.parentRunId) parentRunId = delegated.parentRunId;
      const byLaneId = new Map(delegated.bindings.map((binding) => [binding.laneId, binding]));
      for (const item of batch) {
        const binding = byLaneId.get(item.seed.spec.laneId);
        if (!binding) item.reject(new Error(`delegateLanes did not bind lane ${item.seed.spec.laneId}`));
        else item.resolve(binding);
      }
    } catch (error) {
      for (const item of batch) item.reject(error);
    }
  };

  const enqueueDelegation = (seed: FleetProgramDelegationSeed): Promise<FleetProgramDelegationBinding> => {
    return new Promise((resolve, reject) => {
      pendingDelegations.push({ seed, resolve, reject });
      if (delegationFlushScheduled) return;
      delegationFlushScheduled = true;
      queueMicrotask(() => {
        delegationFlushScheduled = false;
        const batch = pendingDelegations.splice(0);
        void flushDelegations(batch);
      });
    });
  };

  let escalationWrite: Promise<void> | undefined;
  const applyEscalation = (reason: string) => {
    if (!escalationReason) escalationReason = reason;
    if (escalatedEventApplied) return;
    escalatedEventApplied = true;
    escalationWrite = hooks.applyEvent({ kind: "program-escalated", at: hooks.now(), reason: escalationReason })
      .then(() => {
        escalationDelivered = true;
      })
      .catch((error: unknown) => {
        log(`program-escalated event failed: ${messageForError(error)}`);
      });
  };

  const failCall = (input: {
    callIndex: number;
    callKind: CallKind;
    specHash: string;
    laneId?: string;
    taskId?: string;
    error: unknown;
  }): never => {
    const message = messageForError(input.error);
    journalFinished({
      callIndex: input.callIndex,
      callKind: input.callKind,
      specHash: input.specHash,
      laneId: input.laneId,
      taskId: input.taskId,
      error: message
    });
    throw input.error instanceof Error ? input.error : new Error(message);
  };

  const lane = async (spec: FleetProgramLaneSpec): Promise<FleetProgramLaneResult> => {
    const callIndex = nextIndex++;
    let normalized: NormalizedProgramLaneSpec;
    let specHash: string;
    try {
      normalized = normalizeProgramLaneSpec(spec, callIndex, input.defaults);
      specHash = hashProgramCallSpec(normalized);
      if (seenLaneIds.has(normalized.laneId)) {
        throw new FleetProgramSpecError(`lane call ${callIndex}: duplicate laneId ${normalized.laneId}`);
      }
      seenLaneIds.add(normalized.laneId);
    } catch (error) {
      specHash = hashProgramCallSpec({ invalidLaneCall: callIndex, spec });
      return failCall({ callIndex, callKind: "lane", specHash, error });
    }

    const cached = cachedCall<FleetProgramLaneResult>(callIndex, "lane", specHash);
    if (cached.kind === "finished") {
      const result = { ...cached.result, claims: [...normalized.claims] };
      laneResults.set(result.laneId, result);
      return result;
    }
    if (cached.kind === "errored") throw new Error(cached.error);
    if (cached.kind === "started-lane") {
      const laneId = cached.record.laneId ?? normalized.laneId;
      const taskId = cached.record.taskId!;
      try {
        // Re-attach: the lane was delegated before the crash, but may never have
        // been provisioned/spawned. Spawn-pending lanes are reconciled by the
        // daemon at resume; a still-"delegated" lane is ours to arm or it would
        // never go terminal and this wait would hang the program forever.
        if (hooks.getState().lanes[laneId]?.status === "delegated") {
          const provision = await hooks.provisionLane(laneId);
          if (provision.exitCode !== 0) {
            throw new Error(`provision failed for lane ${laneId}: exit ${provision.exitCode}`);
          }
          await hooks.spawnLane(laneId);
        }
        await hooks.waitForLaneTerminal(laneId);
      } catch (error) {
        return failCall({ callIndex, callKind: "lane", specHash, laneId, taskId, error });
      }
      const result = await liftLaneResult(input, laneId, taskId, normalized.claims);
      laneResults.set(result.laneId, result);
      journalFinished({ callIndex, callKind: "lane", specHash, laneId, taskId, result });
      return result;
    }

    journalStarted({ callIndex, callKind: "lane", specHash, laneId: normalized.laneId });
    let binding: FleetProgramDelegationBinding | undefined;
    try {
      binding = await enqueueDelegation({ callIndex, spec: normalized, ...(currentPhase ? { programPhase: currentPhase } : {}) });
      journalStarted({
        callIndex,
        callKind: "lane",
        specHash,
        laneId: normalized.laneId,
        taskId: binding.taskId
      });
      const provision = await hooks.provisionLane(normalized.laneId);
      if (provision.exitCode !== 0) {
        throw new Error(`provision failed for lane ${normalized.laneId}: exit ${provision.exitCode}`);
      }
      await hooks.spawnLane(normalized.laneId);
      await hooks.waitForLaneTerminal(normalized.laneId);
      const result = await liftLaneResult(input, normalized.laneId, binding.taskId, normalized.claims);
      laneResults.set(result.laneId, result);
      journalFinished({
        callIndex,
        callKind: "lane",
        specHash,
        laneId: normalized.laneId,
        taskId: binding.taskId,
        result
      });
      return result;
    } catch (error) {
      return failCall({
        callIndex,
        callKind: "lane",
        specHash,
        laneId: normalized.laneId,
        taskId: binding?.taskId,
        error
      });
    }
  };

  const parallel = async <T>(thunks: ReadonlyArray<() => Promise<T>>): Promise<Array<T | null>> => {
    const results: Array<T | null> = Array.from({ length: thunks.length }, () => null);
    const limit = concurrencyLimit(thunks.length, input.budget.recommendedMaxConcurrent);
    let next = 0;
    const worker = async () => {
      while (next < thunks.length) {
        const index = next++;
        try {
          results[index] = await thunks[index]!();
        } catch (error) {
          log(`parallel item ${index} failed: ${messageForError(error)}`);
          results[index] = null;
        }
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
    return results;
  };

  const pipeline: FleetProgramContext["pipeline"] = async (items, ...stages) => {
    const thunks = items.map((item, index) => async () => {
      let previous: unknown = item;
      for (const stage of stages) {
        try {
          previous = await stage(previous, item, index);
        } catch (error) {
          log(`pipeline item ${index} failed: ${messageForError(error)}`);
          return null;
        }
      }
      return previous;
    });
    return parallel(thunks);
  };

  const phase = (name: string) => {
    currentPhase = name;
    log(`phase: ${name}`);
    void hooks.applyEvent({ kind: "program-phase", at: hooks.now(), name }).catch((error: unknown) => {
      log(`program-phase event failed: ${messageForError(error)}`);
    });
  };

  const gate = async (command: string, opts?: { cwd?: string; timeoutMinutes?: number }): Promise<{ exitCode: number }> => {
    const callIndex = nextIndex++;
    if (declaredMutation === "integration") {
      const specHash = hashProgramCallSpec({ invalidGateCall: callIndex, command, opts });
      return failCall({
        callIndex,
        callKind: "gate",
        specHash,
        error: new FleetProgramSpecError(
          "integration programs cannot use ordinary gate shell execution; use report() or integrate()"
        )
      });
    }
    const timeoutMinutes = Math.max(1, opts?.timeoutMinutes ?? 15);
    const resolved = { command, cwd: opts?.cwd ?? input.repoRoot, timeoutMinutes };
    const specHash = hashProgramCallSpec(resolved);
    const cached = cachedCall<{ exitCode: number }>(callIndex, "gate", specHash);
    if (cached.kind === "finished") return cached.result;
    if (cached.kind === "errored") throw new Error(cached.error);

    journalStarted({ callIndex, callKind: "gate", specHash });
    try {
      const result = await hooks.runCommand(command, {
        cwd: resolved.cwd,
        timeoutMs: timeoutMinutes * 60_000,
        effect: "verification"
      });
      const lifted = { exitCode: result.exitCode };
      journalFinished({ callIndex, callKind: "gate", specHash, result: lifted });
      return lifted;
    } catch (error) {
      return failCall({ callIndex, callKind: "gate", specHash, error });
    }
  };

  const report: FleetProgramContext["report"] = async (reportSpec) => {
    const callIndex = nextIndex++;
    const name = typeof reportSpec?.name === "string" ? reportSpec.name.trim() : "";
    const invalidSpecHash = (): string => hashProgramCallSpec({ invalidReportCall: callIndex });
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
      return failCall({
        callIndex,
        callKind: "report",
        specHash: invalidSpecHash(),
        error: new FleetProgramSpecError(
          "report: name must be a lowercase alphanumeric/dash slug and data must be an object"
        )
      });
    }
    try {
      assertProgramReportData(reportSpec.data);
    } catch (error) {
      return failCall({
        callIndex,
        callKind: "report",
        specHash: invalidSpecHash(),
        error
      });
    }
    const resolved = { name, data: reportSpec.data };
    const specHash = hashProgramCallSpec(resolved);
    const cached = cachedCall<{ path: string; timelineRecorded: boolean }>(callIndex, "report", specHash);
    if (cached.kind === "finished") return cached.result;
    if (cached.kind === "errored") throw new Error(cached.error);

    journalStarted({ callIndex, callKind: "report", specHash });
    try {
      const result = await hooks.publishReport(resolved);
      journalFinished({ callIndex, callKind: "report", specHash, result });
      return result;
    } catch (error) {
      return failCall({ callIndex, callKind: "report", specHash, error });
    }
  };

  const integrate = async (opts: FleetProgramIntegrateOptions): Promise<FleetProgramIntegrateResult> => {
    const callIndex = nextIndex++;
    let resolved: ResolvedIntegrateOptions;
    try {
      resolved = resolveIntegrateOptions(opts, declaredJoinPolicy, declaredMutation);
    } catch (error) {
      const specHash = hashProgramCallSpec({ invalidIntegrateCall: callIndex, opts });
      return failCall({ callIndex, callKind: "integrate", specHash, error });
    }
    const specHash = hashProgramCallSpec(resolved);
    const cached = cachedCall<FleetProgramIntegrateResult>(callIndex, "integrate", specHash);
    if (cached.kind === "finished") {
      // A cached escalation must still shape the run outcome truthfully — the
      // program-escalated event already exists in the journal, so only the
      // runner-local reason needs restoring (the reducer dedupes regardless).
      if (cached.result.escalated && !escalationReason) {
        escalationReason = cached.result.escalated;
        escalatedEventApplied = true;
        escalationDelivered = true; // the event line is already durable in the journal
      }
      return cached.result;
    }
    if (cached.kind === "errored") throw new Error(cached.error);

    journalStarted({ callIndex, callKind: "integrate", specHash });
    const result: FleetProgramIntegrateResult = { picked: [], skipped: [], joined: false };
    try {
      const selected = resolved.lanes.map((laneId) => laneResults.get(laneId));
      const missingLaneIndex = selected.findIndex((item) => !item);
      if (missingLaneIndex !== -1) {
        const reason = `integration authorization failed: lane ${resolved.lanes[missingLaneIndex]} has no journaled settlement result`;
        result.escalated = reason;
        applyEscalation(reason);
        journalFinished({ callIndex, callKind: "integrate", specHash, result });
        return result;
      }
      const selectedResults = selected as FleetProgramLaneResult[];
      const executorsByLane = new Map(selectedResults.map((executor) => [executor.laneId, executor]));
      const executorsByReviewer = new Map<string, FleetProgramLaneResult[]>();
      for (const binding of resolved.reviews) {
        const executor = executorsByLane.get(binding.executorLaneId)!;
        const assigned = executorsByReviewer.get(binding.reviewerLaneId) ?? [];
        assigned.push(executor);
        executorsByReviewer.set(binding.reviewerLaneId, assigned);
      }
      for (const [reviewerLaneId, executors] of executorsByReviewer) {
        const reviewer = laneResults.get(reviewerLaneId);
        const authorizationError = integrationAuthorizationError(executors, reviewer);
        if (authorizationError) {
          const reason = `integration authorization failed for reviewer ${reviewerLaneId}: ${authorizationError}`;
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
      }

      let joinedFanout: { winnerTaskId?: string; winnerTaskIds?: string[] } | undefined;
      if (resolved.join) {
        if (!parentRunId) {
          const reason = `join failed: no parent run id for ${resolved.joinPolicy} policy`;
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
        try {
          joinedFanout = await hooks.joinFanout({
            runId: parentRunId,
            joinPolicy: resolved.joinPolicy,
            requireFleetVerification: true
          });
          result.joined = true;
        } catch (error) {
          const reason = `join failed: ${messageForError(error)}`;
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
      }
      const winnerTaskIds = new Set(joinedFanout?.winnerTaskIds ?? (joinedFanout?.winnerTaskId ? [joinedFanout.winnerTaskId] : []));
      const orderedResults = [...selectedResults]
        .sort((a, b) => {
          const left = hooks.getState().lanes[a.laneId]?.settledAt ?? "";
          const right = hooks.getState().lanes[b.laneId]?.settledAt ?? "";
          const time = left.localeCompare(right);
          return time !== 0 ? time : a.laneId.localeCompare(b.laneId);
        });

      const authorized: Array<{ lane: FleetProgramLaneResult; worktree: string }> = [];
      for (const lane of orderedResults) {
        if (resolved.joinPolicy !== "all" && !winnerTaskIds.has(lane.taskId)) {
          result.skipped.push({ laneId: lane.laneId, reason: `not selected by ${resolved.joinPolicy}` });
          continue;
        }
        const worktree = input.worktreePathForLane(lane.laneId);
        if (!worktree) {
          const reason = `integration drift: lane ${lane.laneId} has no worktree for pinned head ${lane.headSha}`;
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
        const live = await hooks.inspectLaneCommits({
          laneId: lane.laneId,
          worktreePath: worktree,
          baseCommit: input.baseCommit,
          claims: lane.claims
        });
        if (live.headSha !== lane.headSha || !sameStrings(live.commits, lane.commits ?? [])) {
          const reason = `integration drift: lane ${lane.laneId} changed after review (pinned ${lane.headSha}, live ${live.headSha})`;
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
        if ((lane.commits ?? []).length === 0) {
          result.skipped.push({ laneId: lane.laneId, reason: "no commits" });
          continue;
        }
        authorized.push({ lane, worktree });
      }

      if (resolved.custom) {
        const inspectCustomTarget = async (
          stage: "before command" | "after command"
        ): Promise<{ error?: string; headSha?: string }> => {
          const status = await hooks.runCommand(
            "git status --porcelain=v1 --untracked-files=all",
            {
              cwd: input.repoRoot,
              timeoutMs: 60_000,
              effect: "verification"
            }
          );
          if (status.exitCode !== 0) return { error: `custom integration target cleanliness check failed ${stage}` };
          if (status.stdout.trim()) return { error: `custom integration target is not clean ${stage}` };
          const head = await hooks.runCommand(
            "git rev-parse HEAD",
            {
              cwd: input.repoRoot,
              timeoutMs: 60_000,
              effect: "verification"
            }
          );
          const headSha = head.stdout.trim();
          if (head.exitCode !== 0 || !FULL_COMMIT_SHA.test(headSha)) {
            return { error: `custom integration target HEAD check failed ${stage}` };
          }
          return { headSha };
        };
        const preflight = await inspectCustomTarget("before command");
        if (preflight.error) {
          result.escalated = preflight.error;
          applyEscalation(preflight.error);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
        let custom: { exitCode: number; stdout: string; stderr: string } | undefined;
        let customError: unknown;
        try {
          custom = await hooks.runCommand(resolved.custom.command, {
            cwd: input.repoRoot,
            timeoutMs: resolved.custom.timeoutMinutes * 60_000,
            effect: "integration"
          });
        } catch (error) {
          customError = error;
        }
        const postflight = await inspectCustomTarget("after command");
        const postflightError = postflight.error ?? (
          postflight.headSha !== preflight.headSha
            ? `custom integration target HEAD changed after command (pinned ${preflight.headSha}, live ${postflight.headSha})`
            : undefined
        );
        if (postflightError) {
          result.escalated = postflightError;
          applyEscalation(postflightError);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
        if (customError) throw customError;
        if (!custom) throw new Error("custom integration command returned no result");
        result.customCommand = { exitCode: custom.exitCode };
        if (custom.exitCode !== 0) {
          const reason = `custom integration command exited ${custom.exitCode}`;
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
        result.picked.push(...authorized.map(({ lane }) => ({
          laneId: lane.laneId,
          commits: [...(lane.commits ?? [])]
        })));
        journalFinished({ callIndex, callKind: "integrate", specHash, result });
        return result;
      }

      if (authorized.length > 0) {
        const targetStatus = await hooks.runCommand(
          "git status --porcelain=v1 --untracked-files=all",
          {
            cwd: input.repoRoot,
            timeoutMs: 60_000,
            effect: "verification"
          }
        );
        if (targetStatus.exitCode !== 0 || targetStatus.stdout.trim()) {
          const reason = targetStatus.exitCode === 0
            ? "integration target is not clean"
            : "integration target cleanliness check failed";
          result.escalated = reason;
          applyEscalation(reason);
          journalFinished({ callIndex, callKind: "integrate", specHash, result });
          return result;
        }
      }

      for (const { lane } of authorized) {
        const pickedForLane: string[] = [];
        for (const sha of lane.commits ?? []) {
          const picked = await hooks.runCommand(`git cherry-pick --allow-empty --empty=keep ${sha}`, {
            cwd: input.repoRoot,
            timeoutMs: 60_000,
            effect: "integration"
          });
          if (picked.exitCode !== 0) {
            await hooks.runCommand("git cherry-pick --abort", {
              cwd: input.repoRoot,
              timeoutMs: 60_000,
              effect: "integration"
            }).catch(() => undefined);
            const reason = `integration conflict: lane ${lane.laneId} commit ${sha}`;
            result.escalated = reason;
            applyEscalation(reason);
            result.picked.push({ laneId: lane.laneId, commits: pickedForLane });
            journalFinished({ callIndex, callKind: "integrate", specHash, result });
            return result;
          }
          pickedForLane.push(sha);
        }
        result.picked.push({ laneId: lane.laneId, commits: pickedForLane });
      }

      journalFinished({ callIndex, callKind: "integrate", specHash, result });
      return result;
    } catch (error) {
      return failCall({ callIndex, callKind: "integrate", specHash, error });
    }
  };

  const ctx: FleetProgramContext = {
    lane,
    parallel,
    pipeline,
    phase,
    gate,
    report,
    integrate,
    escalate: applyEscalation,
    log,
    ...(input.args !== undefined ? { args: input.args } : {}),
    group: {
      fanOutGroupId: input.group.fanOutGroupId,
      workspaceId: input.group.workspaceId,
      ...(input.group.projectId ? { projectId: input.group.projectId } : {})
    },
    budget: input.budget
  };

  try {
    await input.module.default(ctx);
  } catch (error) {
    applyEscalation(`program threw: ${messageForError(error)}`);
  }

  if (escalationReason) {
    // The fire-and-forget write from escalate() may have been lost; the reducer
    // only finishes a program fleet once programDone is set, so an undelivered
    // escalation would leave the daemon un-finishable. Await a durable write —
    // a rejection here propagates to the daemon's containment, which retries.
    if (escalationWrite) await escalationWrite;
    if (!escalationDelivered) {
      await hooks.applyEvent({ kind: "program-escalated", at: hooks.now(), reason: escalationReason });
    }
    return { outcome: "escalated", escalationReason };
  }

  await hooks.applyEvent({ kind: "program-finished", at: hooks.now() });
  return { outcome: "completed" };
}

async function liftLaneResult(
  input: RunFleetProgramInput,
  laneId: string,
  taskId: string,
  claims: string[]
): Promise<FleetProgramLaneResult> {
  const hooks = input.hooks;
  const lane = hooks.getState().lanes[laneId];
  const result: FleetProgramLaneResult = {
    laneId,
    taskId,
    claims: [...claims],
    ...(lane?.runId ? { runId: lane.runId } : {}),
    ...(lane?.readOnly !== undefined ? { readOnly: lane.readOnly } : {}),
    laneStatus: lane?.status === "quarantined" ? "quarantined" : "settled",
    ...(lane?.runStatus ? { runStatus: lane.runStatus } : {}),
    respawnCount: lane?.respawnCount ?? 0,
    ...(lane?.gate && typeof lane.gate.exitCode === "number"
      ? { gate: { command: lane.gate.command, exitCode: lane.gate.exitCode } }
      : {}),
    ...(lane?.quarantineReason ? { quarantineReason: lane.quarantineReason } : {})
  };

  try {
    const task = hooks.snapshot().workflowTasks.find((item) => item.id === taskId);
    const safeResult = isRecord(task?.safeResult) ? task.safeResult : undefined;
    if (typeof safeResult?.summary === "string") result.summary = safeResult.summary;
    if (typeof safeResult?.reviewDecision === "string" && safeResult.reviewDecision.trim()) {
      result.reviewDecision = safeResult.reviewDecision.trim();
    }
    // Lifted even when malformed: dropping an unrecognized status would read as "none reported".
    if (safeResult?.verificationStatus !== undefined && safeResult.verificationStatus !== null) {
      result.verificationStatus = safeResult.verificationStatus;
    }
    // Preserve malformed entries too: filtering could hide an invalid or duplicate
    // criterion from a program that requires exact coverage.
    if (safeResult?.acceptanceReviews !== undefined) result.acceptanceReviews = safeResult.acceptanceReviews;
    const evidenceRefs = evidenceRefsFromSafeResult(safeResult);
    if (evidenceRefs.length > 0) result.evidenceRefs = evidenceRefs;
    const reviewedTaskIds = stringArrayFromSafeResult(safeResult?.reviewedTaskIds);
    if (reviewedTaskIds.length > 0) result.reviewedTaskIds = reviewedTaskIds;
    const reviewedHeads = reviewedHeadsFromSafeResult(safeResult?.reviewedHeads);
    if (Object.keys(reviewedHeads).length > 0) result.reviewedHeads = reviewedHeads;
  } catch {
    // A task projection failure must not erase the terminal lane state. Git
    // settlement pinning below remains mandatory for successful writable lanes.
  }

  if (result.laneStatus === "settled" && result.runStatus === "succeeded" && !lane?.readOnly) {
    const worktreePath = input.worktreePathForLane(laneId);
    if (!worktreePath) throw new Error(`cannot pin successful writable lane ${laneId}: missing worktree`);
    const pinned = await hooks.inspectLaneCommits({
      laneId,
      worktreePath,
      baseCommit: input.baseCommit,
      claims
    });
    assertValidLanePin(laneId, pinned);
    result.headSha = pinned.headSha;
    result.commits = [...pinned.commits];
  }
  return result;
}

function evidenceRefsFromSafeResult(result: Record<string, unknown> | undefined): string[] {
  if (!result) return [];
  const refs = new Set<string>();
  for (const key of ["evidenceRefs", "evidenceRef"]) {
    const value = result[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) refs.add(item.trim());
      }
    } else if (typeof value === "string" && value.trim()) {
      refs.add(value.trim());
    }
  }
  return [...refs];
}

function stringArrayFromSafeResult(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean))];
}

function reviewedHeadsFromSafeResult(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const entries = Object.entries(value)
    .filter((entry): entry is [string, string] =>
      Boolean(entry[0].trim()) && typeof entry[1] === "string" && FULL_COMMIT_SHA.test(entry[1].trim())
    )
    .map(([taskId, headSha]) => [taskId.trim(), headSha.trim()] as const);
  return Object.fromEntries(entries);
}

function assertValidLanePin(
  laneId: string,
  pin: { headSha: string; commits: string[] }
): void {
  if (!FULL_COMMIT_SHA.test(pin.headSha)) {
    throw new Error(`cannot pin lane ${laneId}: HEAD is not a full commit SHA`);
  }
  if (
    pin.commits.length > MAX_PINNED_LANE_COMMITS ||
    new Set(pin.commits).size !== pin.commits.length ||
    pin.commits.some((sha) => !FULL_COMMIT_SHA.test(sha))
  ) {
    throw new Error(`cannot pin lane ${laneId}: commit set contains a non-canonical SHA`);
  }
  if (pin.commits.length > 0 && pin.commits.at(-1) !== pin.headSha) {
    throw new Error(`cannot pin lane ${laneId}: ordered commit set does not end at HEAD`);
  }
}

function integrationAuthorizationError(
  executors: readonly FleetProgramLaneResult[],
  reviewer: FleetProgramLaneResult | undefined
): string | undefined {
  for (const executor of executors) {
    if (executor.readOnly !== false) return `executor ${executor.laneId} was not a writable lane`;
    if (executor.laneStatus !== "settled" || executor.runStatus !== "succeeded") {
      return `executor ${executor.laneId} did not settle successfully`;
    }
    if (executor.gate && executor.gate.exitCode !== 0) {
      return `executor ${executor.laneId} completion gate failed`;
    }
    if (!executor.headSha || !executor.commits) {
      return `executor ${executor.laneId} has no immutable settlement pin`;
    }
    // A reported status must be `passed`. The hub refuses to store a completion that omits a
    // status its contract declares, so an absent one here means the contract declares none.
    if (!fleetVerificationSatisfied(executor.verificationStatus, false)) {
      return `executor ${executor.laneId} verification did not pass (verification_not_passed)`;
    }
  }
  if (!reviewer || reviewer.laneStatus !== "settled" || reviewer.runStatus !== "succeeded") {
    return "reviewer did not settle successfully";
  }
  if (reviewer.readOnly !== true) return "reviewer was not a read-only lane";
  if (reviewer.gate && reviewer.gate.exitCode !== 0) return "reviewer completion gate failed";
  if (reviewer.reviewDecision?.trim().toLowerCase() !== "approve") {
    return "reviewer did not canonically approve";
  }
  // Approve never outranks the reviewer's own verification status (issue #189).
  if (!fleetVerificationSatisfied(reviewer.verificationStatus, false)) {
    return "reviewer verification did not pass (verification_not_passed)";
  }

  const expectedHeads = Object.fromEntries(
    executors.map((executor) => [executor.taskId, executor.headSha!] as const)
  );
  const expectedTaskIds = Object.keys(expectedHeads).sort();
  const reviewedTaskIds = [...(reviewer.reviewedTaskIds ?? [])].sort();
  if (!sameStrings(reviewedTaskIds, expectedTaskIds)) {
    return "reviewer task coverage does not exactly match its executor bindings";
  }
  const reviewedHeads = reviewer.reviewedHeads ?? {};
  const reviewedHeadTaskIds = Object.keys(reviewedHeads).sort();
  if (
    !sameStrings(reviewedHeadTaskIds, expectedTaskIds) ||
    expectedTaskIds.some((taskId) => reviewedHeads[taskId] !== expectedHeads[taskId])
  ) {
    return "reviewer head coverage does not exactly match the immutable executor pins";
  }

  const executorEvidence: string[] = [];
  for (const executor of executors) {
    const evidence = (executor.evidenceRefs ?? []).map((item) => item.trim()).filter(Boolean);
    if (evidence.length === 0) return `executor ${executor.laneId} supplied no evidence`;
    executorEvidence.push(...evidence);
  }
  const reviewerEvidence = new Set((reviewer.evidenceRefs ?? []).map((item) => item.trim()).filter(Boolean));
  if (!executorEvidence.every((item) => reviewerEvidence.has(item))) {
    return "reviewer did not anchor every executor evidence reference";
  }
  return undefined;
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function resolveIntegrateOptions(
  opts: FleetProgramIntegrateOptions,
  declaredJoinPolicy: JoinPolicy,
  declaredMutation: "none" | "integration"
): ResolvedIntegrateOptions {
  if (declaredMutation !== "integration") {
    throw new FleetProgramSpecError("integrate: program meta must declare mutation integration");
  }
  if (!opts || typeof opts !== "object") {
    throw new FleetProgramSpecError("integrate: typed options are required");
  }
  if (opts?.order !== undefined && opts.order !== "completion") {
    throw new FleetProgramSpecError(`integrate: unsupported order ${opts.order}`);
  }
  if (opts?.conflict !== undefined && opts.conflict !== "escalate") {
    throw new FleetProgramSpecError(`integrate: unsupported conflict ${opts.conflict}`);
  }
  if (opts?.joinPolicy !== undefined && opts.joinPolicy !== declaredJoinPolicy) {
    throw new FleetProgramSpecError(
      `integrate: joinPolicy ${opts.joinPolicy} must match meta.joinPolicy ${declaredJoinPolicy} declared before lanes`
    );
  }
  if (opts?.join === false) {
    throw new FleetProgramSpecError("integrate: verified join cannot be disabled before local mutation");
  }
  if (!Array.isArray(opts.lanes) || opts.lanes.length === 0) {
    throw new FleetProgramSpecError("integrate: at least one explicit lane is required");
  }
  const lanes = [...new Set(opts.lanes.map((laneId) => String(laneId).trim()))];
  if (
    lanes.length !== opts.lanes.length ||
    lanes.some((laneId) => !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(laneId))
  ) {
    throw new FleetProgramSpecError("integrate: lane ids must be unique alphanumeric/dash identifiers");
  }
  if (!Array.isArray(opts.reviews)) {
    throw new FleetProgramSpecError("integrate: typed review bindings are required");
  }
  const reviews = opts.reviews.map((binding) => ({
    executorLaneId: String(binding?.executorLaneId ?? "").trim(),
    reviewerLaneId: String(binding?.reviewerLaneId ?? "").trim()
  }));
  if (
    reviews.length !== lanes.length ||
    reviews.some((binding) =>
      !lanes.includes(binding.executorLaneId) ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/i.test(binding.reviewerLaneId)
    ) ||
    new Set(reviews.map((binding) => binding.executorLaneId)).size !== lanes.length
  ) {
    throw new FleetProgramSpecError("integrate: every explicit lane requires exactly one typed reviewer binding");
  }
  let custom: ResolvedIntegrateOptions["custom"];
  if (opts.custom !== undefined) {
    const command = typeof opts.custom.command === "string" ? opts.custom.command.trim() : "";
    if (!command || command.length > 65_536) {
      throw new FleetProgramSpecError("integrate: custom command must be a non-empty line of at most 65536 chars");
    }
    if (command.includes("\n") || command.includes("\r")) {
      throw new FleetProgramSpecError("integrate: custom command must be one line");
    }
    custom = {
      command,
      timeoutMinutes: Math.max(1, Math.min(opts.custom.timeoutMinutes ?? 60, 180))
    };
    if (declaredJoinPolicy !== "all") {
      throw new FleetProgramSpecError(
        "integrate: custom integration requires joinPolicy all so its static command cannot bypass winner selection"
      );
    }
  }
  return {
    order: "completion",
    conflict: "escalate",
    join: true,
    joinPolicy: declaredJoinPolicy,
    lanes,
    reviews,
    ...(custom ? { custom } : {})
  };
}

function concurrencyLimit(length: number, recommendedMaxConcurrent: number): number {
  if (length <= 0) return 0;
  return Math.min(length, Math.max(1, recommendedMaxConcurrent));
}

function messageForError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
