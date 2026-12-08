---
name: serai-workflows
description: Operate Serai workflow runs, delegated subtasks, schedules, and diagnostics bundles. Use for starting/finishing/cancelling runs, run timelines, delegating to other agents, recurring schedules, and "what's failing" diagnostics — durable multi-step process state, not memories or receipts.
---

# Serai Workflows

## Overview

A **workflow run** is a multi-step, durable process bound to a task. It carries its own state (`running`, `waiting_approval`, `blocked`, `succeeded`, `failed`, `cancelled`), append-only events (`ContextCompiled`, `ToolRequested`, `ApprovalRequired`, `ToolResult`, `DelegationStarted`, `CheckpointWritten`, `RunFinished`, etc.), and a timeline view. Runs are how the hub tracks "ongoing work" without polluting memory (declarative facts) or receipts (audit trail) — though every meaningful run event writes a receipt.

Runs compose with three adjacent concepts:

- **Delegated tasks** — a run can spawn a sub-task assigned to another agent (Codex → Claude Code, local Codex → cloud Managed Agent, etc.) and resolve when the delegate finishes.
- **Schedules** — saved recurring work (cron-like cadence) that creates a fresh run on each trigger.
- **Diagnostics bundles** — point-in-time snapshots of run state + recent receipts + policy decisions, used when a run misbehaves and the user wants a packaged report.

## When to use

Load this skill when:

- the agent is about to start a multi-step process and wants the durable run handle (e.g. a deploy, a migration, a long research run, a multi-tool sequence);
- a sub-task should be delegated to another agent or session;
- a run must transition to `succeeded` / `failed` / `cancelled` and a final receipt must close out;
- the user asks "what's in flight", "show the timeline", "is the run done", "what happened on that run";
- recurring work needs a schedule (or an existing schedule must be paused / triggered now);
- a diagnostics bundle is needed for a misbehaving run or for forensics;
- a saved recipe / workflow load must hydrate into the current scope.

## Core operations

### List runs and start a new one

CLI:

```bash
hub runs       --json
hub run-start  --surface <surface> --task "<task>" --json
```

MCP:

```json
{"tool":"hub_start_run","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","task":"<task>"}}
```

`run-start` returns a `runId` that all subsequent events anchor to. Pass `--runId <runId>` on `hook-pretool` / `hook-posttool` / `approval` / `invoke-tool` to thread events into the run timeline automatically.

### Append a run event

When the agent makes a meaningful step that isn't already a pre/post-tool hook (e.g. a planning checkpoint, an external observation, a manual milestone), append a custom event:

```bash
hub run-event --runId <runId> --runEvent <type> --title "<short summary>" --input '<bodyJson>' --json
```

```json
{"tool":"hub_append_run_event","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","runId":"<runId>","eventType":"<type>","summary":"<short summary>","body":{}}}
```

Event types include `ContextCompiled`, `ToolRequested`, `ApprovalRequired`, `ToolResult`, `DelegationStarted`, `DelegationResult`, `CheckpointWritten`, `RunFinished`, `RunFailed`, `RunCancelled`, `DelegationProgressNoted`. Use the source enum; custom event literals are rejected by the CLI.

### Read the timeline

```bash
hub run-timeline --runId <runId> --json
```

```json
{"tool":"hub_list_run_events","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","runId":"<runId>"}}
{"tool":"hub_get_run_timeline","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","runId":"<runId>"}}
```

The timeline includes the events, the current run state, the latest receipts, and any pending approvals.

### Finish, fail, or cancel a run

```bash
hub run-finish --runId <runId> --summary "<closeout summary>" --json
hub run-fail   --runId <runId> --summary "<failure reason>" --json
hub run-cancel --runId <runId> --summary "<cancel reason>" --json
```

MCP: all three map to `hub_finish_run` with a `status` argument (`succeeded`, `failed`, `cancelled`):

```json
{"tool":"hub_finish_run","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","runId":"<runId>","status":"succeeded","summary":"<closeout summary>"}}
```

Closing a run is mandatory. A run left in `running` indefinitely indicates a leak — the timeline will surface it. **Every closure writes a receipt** linking the run to the closeout reason.

### Delegate a task to another agent

CLI:

```bash
hub delegate --runId <parentRunId> --surface <targetSurface> --subject "<task summary>" --content '<inputsJson>' --json
```

```json
{"tool":"hub_delegate_task","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","parentRunId":"<parentRunId>","targetSurface":"<targetSurface>","summary":"<task summary>","inputs":{}}}
```

Delegation creates a `delegatedTask` resource bound to the parent run, picks a target surface (`claude-code`, `codex`, `cursor`, `claude-managed-agent`, `hermes`, `openclaw`, or a specific `actorId`), and writes a `Handoff` event. The delegate completes via `task-complete`; the parent run consumes the result and resumes.

### Inspect / complete / cancel a delegated task

```bash
hub task-status   --resourceId <taskId> --json
hub task-complete --taskId <taskId> --input '<outputJson>' --json
hub task-cancel   --taskId <taskId> --reason "<reason>" --json
```

```json
{"tool":"hub_get_workflow_task","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","taskId":"<taskId>"}}
{"tool":"hub_complete_workflow_task","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","taskId":"<taskId>","output":{}}}
{"tool":"hub_cancel_workflow_task","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","taskId":"<taskId>","reason":"<reason>"}}
```

### Schedules — recurring runs

```bash
hub schedules           --json
hub schedules-create    --name "<schedule name>" --targetKind recipe --targetRecipe "<recipeIdOrSlug>" --intervalMinutes <N> --nextRunAt "<ISO timestamp>" --json
hub schedules-pause     --resourceId <scheduleId> --json
hub schedules-run-now   --resourceId <scheduleId> --json
```

MCP:

```json
{"tool":"hub_list_workflow_schedules","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
{"tool":"hub_create_workflow_schedule","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<schedule name>","targetKind":"recipe","targetRecipeSlug":"<recipeSlug>","intervalMinutes":<N>,"nextRunAt":"<ISO timestamp>"}}
{"tool":"hub_pause_workflow_schedule","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","scheduleId":"<scheduleId>"}}
{"tool":"hub_run_workflow_schedule_now","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","scheduleId":"<scheduleId>"}}
```

Schedules repeat on a fixed `intervalMinutes` cadence anchored at `nextRunAt` (an ISO timestamp), not cron expressions. The hub does not self-tick: a host wake-loop (systemd `.timer`, `pg_cron`, or a Claude Code `ScheduleWakeup`) calls `hub_run_due_workflow_schedules` / `schedules-due` to materialize due runs. Pausing is non-destructive; the schedule survives and can be resumed.

### Diagnostics bundles

When a run misbehaves or a forensic snapshot is needed:

```bash
hub diagnostics --runId <runId> --json
```

```json
{"tool":"hub_get_diagnostics_bundle","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","runId":"<runId>"}}
```

The bundle includes run state, the timeline, the last N receipts, recent policy decisions, the active context-frame contract hash, and any pending approvals. Redaction follows the receipt-visibility tiers ([`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md)).

### Load a saved workflow / recipe

```bash
hub load --resourceId <savedWorkflowId> --content '<paramsJson>' --json
```

Loads a saved run template into the current scope and returns a new run id. Pair with `plan-run` ([`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md)) for recipes when the workflow is recipe-shaped.

## Boundaries

- **Runs are workflow state, not memory.** Do not write run state into [`serai-memory`](../serai-memory/SKILL.md). The fact "we ran the deploy" can become a memory after the run closes; the fact "the run is at step 3 waiting on approval" is run state.
- **Close every run.** Leaving runs in `in_flight` indefinitely is a leak. If the work is paused, transition to `cancelled` with a reason or to `failed` if it cannot recover. Re-start instead of reviving stale runs.
- **Delegate with explicit handoff context.** The delegate inherits scope (workspace/project) but not session state. Pass the inputs explicitly and document the contract; do not assume the delegate sees the parent's reasoning.
- **Schedules are governed.** A scheduled run goes through the same policy bundle as a manual run — `needs_approval` steps still need a human. Approvals don't auto-grant for scheduled work.
- **Diagnostics is read-only.** Pulling a bundle never mutates the run. It writes a `read`-risk receipt for the bundle creation itself, nothing more.
- **Run events are append-only.** Do not "edit" a past event; append a correcting event referencing the original.

## References

- ADR 0013 — Claude Managed Agents Tunnel (the `claude-managed-agent` surface and delegated-task / handoff contract).
- `docs/prd/agent-context-frame.md` — run events as a feed into the context frame.
- Sibling sub-skills: [`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md) (recipes + plan-run), [`serai-approvals`](../serai-approvals/SKILL.md), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md), [`serai-handoffs`](../serai-handoffs/SKILL.md) (cross-seat handoffs vs cross-surface delegations).
