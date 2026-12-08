---
name: serai-worklog
description: "Use when a durable Serai decision, milestone, or direction change should be logged or read through the cross-agent worklog."
triggers:
  - worklog
  - hub log
  - hub worklog
  - hub_append_worklog
  - hub_get_worklog
  - decision ledger
  - milestone
  - direction change
---

# Serai Worklog

## Overview

The worklog is Serai's cross-agent direction ledger. It is for durable decisions, shipped milestones, and direction changes that should shape how another agent starts tomorrow.

Litmus: "if an agent booting tomorrow would act differently knowing it, log it — otherwise don't".

It is not telemetry, not a task log, not a memory store, and not the war room. Receipts, run events, hook events, and task notes already record execution truth. Memories store declarative facts and are relevance-recalled. The worklog is a compact chronological ledger curated by agents.

## Kinds

- `decision`: a choice that constrains future work, such as an architecture or policy decision.
- `milestone`: a meaningful shipped state, such as a feature campaign landing or a release checkpoint.
- `direction`: a change in path, priority, ownership, or operating posture.

## Scope And Size

Project scope is the default. Use `--global` or MCP `global: true` only when the entry should guide the whole workspace across projects.

Hard caps are enforced at the store boundary: `title` is at most 80 characters and `summary` is at most 400 characters. Keep summaries to 1-3 sentences. Use refs for evidence, not payloads.

Allowed refs are receipt ids, commit shas, doc paths, task ids, and links. Never log secrets, credentials, raw customer data, or decrypted payloads; use receipt ids or `vault://` references instead.

## Write

CLI:

```bash
hub log --kind <decision|milestone|direction> --title "<title>" --summary "<1-3 sentence summary>" [--ref receipt:<id>|commit:<sha>|doc:<path>|task:<id>|link:<url>]... [--global] [--json]
```

Include normal scope and identity flags when the surface cannot resolve them automatically: `--workspace`, `--project`, `--actor`, `--surface`, and optionally `--session`.

MCP:

```json
{"tool":"hub_append_worklog","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"codex","kind":"milestone","title":"<title>","summary":"<summary>","refs":{"commits":["<sha>"]},"global":false,"sessionId":"<sessionId>"}}
```

Load the MCP domain first with `hub_load_tools("worklog")` when the tool is not already materialized.

## Read

CLI:

```bash
hub worklog [--kind <decision|milestone|direction>] [--since <iso>] [--limit <n>] [--global] [--json]
```

MCP:

```json
{"tool":"hub_get_worklog","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","kind":"decision","since":"<iso>","limit":20,"global":false}}
```

Project reads include workspace-global entries. Results are newest-first by `recordedAt`, then `createdAt`.

## Boot Digest

Session boot context includes a compact worklog digest when recent scoped entries exist:

```text
Worklog (recent direction):
[milestone] 2h ago · Ship worklog verbs (codex)
```

Structured context frames expose the same information as `worklogDigest`. The digest is capped at 5 lines and is budget-droppable, so absence can mean "no entries" or "trimmed"; use `hub worklog` / `hub_get_worklog` when the exact timeline matters.

On `Stop` and `PreCompact`, the harness can nudge with: `Big session, no worklog entry — if direction changed or something shipped, hub log it (one line).` It is never blocking.

## Anti-Patterns

- Do not log every command, test run, task note, or lane completion.
- Do not make one fleet campaign produce per-lane worklog rows; the orchestrator writes one milestone for the campaign when it changes direction or lands.
- Do not use worklog as memory. Durable facts go to memory; procedures go to skills; execution evidence goes to receipts.
- Do not paste secrets or long payloads. Reference receipts, commits, docs, tasks, links, or vault refs instead.
- Do not exceed the title/summary caps by splitting a log dump across multiple entries.
