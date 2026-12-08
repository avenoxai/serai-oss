---
name: serai-goals
description: Operate Serai's Goal context lens — named, versioned retrieval/surfacing profiles that bias the context frame for a task. Use for goals/OKRs/milestones, session focus ("this work is about X"), or linking resources to a goal. A soft lens — never a scope, ACL, or permission.
---

# Serai Goals

## Overview

A **Goal** in Serai is a named, versioned, human-authored retrieval and surfacing profile that biases source weights, semantic anchors, explicit resource associations, tool/skill hints, and a short operating-frame note for a task or session. It represents "what kind of work is being centered now" inside an already-authorized workspace/project frame.

Axis model:

```
Workspace → Project → Goal → Session Intent → Task
hard       hard      soft    ephemeral        ephemeral

Seat + Soul = orthogonal human/persona overlays.
ACL / sharing = separate hard permission boundary.
```

**Goal vs Session Intent.** Both are soft lenses that only reorder already-readable context, but they differ in durability. A **Goal** is named, versioned, human-authored, and persists across sessions — create one when a lane of work recurs (`marketing-launch`, `context-usefulness`) and you want anchors, source-weight overrides, tool boosts, and explicit resource links you can audit and reuse. A **Session Intent** (see [serai-agent-bootstrap](../serai-agent-bootstrap/SKILL.md)) is free-form text set for *one session* (`security review`, `docs only`); it needs no profile, introduces no source-weight overrides, and is normalized deterministically. Reach for a Goal for durable focus; reach for Session Intent for a one-off run. They compose — a Goal can define the lane while the intent narrows the current run — and intent never overrides a Goal's weights. Promotion from intent to Goal is an explicit operator action, never automatic.

Critically, **Goals never act as scope, ACL, permission, or planner.** They never grant, revoke, hide, or guarantee access. Anything you can read with a Goal active, you could read without one — the Goal just changes what surfaces, in what order, with what salience.

Goals compose with `context-frame.v1`. The active goal is reflected in the inline `goal` block (`id`, `name`, `scope`, `version`, `anchorsPreview`, `sourceWeightSummary`, `activeBy`, optional `warning`). When a goal is placed inside `contract.summary.operatingBoundary`, the `contractHash` and contract cache `vary` include `goalId`/`goalVersion` — otherwise warm-frame caching would be incorrect.

## When to use

Load this skill when:

- the user names a goal-ish intent (`"focus on the launch this session"`, `"OKR Q3"`, `"the migration milestone"`, `"the auth-rewrite goal"`);
- the agent should propose / create / update / archive a goal profile, or vary the active goal for a session;
- a resource (memory, skill, doc, receipt, recipe) should be **linked** to a goal so retrieval surfaces it when the goal is active, or **unlinked** when it drifts off-goal;
- a returned context frame includes a `goal.warning` (e.g. mismatch between task and active goal) and the agent must reconcile;
- the user asks "what's the active goal", "list our goals", "what's the focus";
- a session-binding goal would help carry intent across compactions / fresh sessions.

## Core operations

### List goals

CLI:

```bash
hub goals --json
```

MCP:

```json
{"tool":"hub_list_goals","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
```

### Create a goal

CLI:

```bash
hub goal --name "<goal name>" --subject "<short description>" --content "<longer description / anchors json>" --json
```

MCP:

```json
{"tool":"hub_create_goal","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<goal name>","description":"<short description>","anchors":["<anchor 1>","<anchor 2>"],"sourceWeightOverrides":{}}}
```

`anchors` are short semantic anchors the retrieval substrate uses to bias source ranking (e.g. `["v0 onboarding", "wizard", "hub connect"]`). `sourceWeightOverrides` allows nudging specific source kinds (`docs`, `memory`, `skill`, `receipt`, `repo-code`) up or down. Status defaults to `draft`; promote to `active` via `goal-update`.

### Update a goal

CLI:

```bash
hub goal-update --resourceId <goalId> --subject "<change summary>" --content '<patchJson>' --json
```

MCP:

```json
{"tool":"hub_update_goal","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","goalId":"<goalId>","patch":{"name":"<new name>","status":"active","anchors":["<...>"]}}}
```

Each update creates a `goal-profile` resource version (same append-only ledger as skills/memories/Soul) so the salience profile is recoverable.

### Link / unlink resources to a goal

When the agent or user identifies that a specific memory, skill, doc, or receipt is **on-goal**, link it so retrieval boosts it when the goal is active.

CLI:

```bash
hub goal-link   --goal <goalId> --resourceKind <memory|skill|document|receipt|recipe> --resourceId <targetResourceId> --json
hub goal-unlink --goal <goalId> --resourceKind <memory|skill|document|receipt|recipe> --resourceId <targetResourceId> --json
```

MCP:

```json
{"tool":"hub_link_resource_to_goal","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","goalId":"<goalId>","resourceKind":"memory","resourceId":"<targetId>"}}
{"tool":"hub_unlink_resource_from_goal","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","goalId":"<goalId>","resourceKind":"memory","resourceId":"<targetId>"}}
```

Linking is **not** a permission change — the linked resource was already readable; the link just biases salience. Unlinking does not delete or hide; it removes the salience boost.

### Activate a goal for a session

There is no separate "activate" command in v0 — the goal becomes active when:

- the agent or user passes `--goalId <id>` to `agent-first` / `context-frame` / `hook-start`, or sets `goalId` in the equivalent MCP arguments; or
- the session is bound to a goal at start (`activeBy: "session-binding"`) — see the operating brief in the context frame.

When the active goal mismatches the task ("active goal is auth-rewrite, but the task says payments-migration"), the frame returns a `goal.warning` field. Treat it as advisory; do not silently change the active goal — surface the mismatch to the user.

## Boundaries

- **Goals are soft, not hard.** They never grant, revoke, hide, or guarantee access. A linked resource is still readable without the goal active; an unlinked resource is still readable with the goal active. ACL / share grants ([`serai-handoffs`](../serai-handoffs/SKILL.md)) are the hard permission boundary.
- **Goals are not projects.** Do not split a workspace into "goal-scoped" views and pretend the divide is enforced. Projects ([`serai-projects-and-workspaces`](../serai-projects-and-workspaces/SKILL.md)) are the hard scope; goals are the salience profile.
- **Goals are not planners.** The hub does not run a planner. A goal can hint tools and skills, but the connected agent chooses the next action.
- **Do not silently switch active goal** to "match" the task. When the frame returns `goal.warning`, surface it. The user might want to update the task, the goal, or accept the mismatch.
- **Linking is auditable, not silent.** Every link / unlink writes a `write`-risk receipt + a `goal-profile` resource version. Bulk-linking on a whim creates churn.
- **Goal anchors are short.** Long goal bodies belong in a doc ([`serai-documents`](../serai-documents/SKILL.md)) with a link from the goal. Anchors should be 3-7 phrases at most.

## References

- `reports/goals-as-context-lens-decision.md` — the full decision doc with schema, contract integration, and the "context lens, not scope" thesis.
- ADR 0015 — Federated Retrieval Substrate (source weights, anchors, recency — the surface a goal biases).
- `docs/prd/agent-context-frame.md` — `context-frame.v1` integration (`goal` block, `contractHash` vary on `goalId`/`goalVersion`).
- Sibling sub-skills: [`serai-documents`](../serai-documents/SKILL.md) (long goal narratives), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md) (goal-profile version ledger), [`serai-handoffs`](../serai-handoffs/SKILL.md) (the *real* permission boundary).
