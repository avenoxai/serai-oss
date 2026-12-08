---
name: serai-receipts-versioning
description: Inspect Serai's receipt audit trail and operate the version ledger / checkpoint rollback path. Use for "what happened / what changed" audit questions, checkpoints and rollbacks, harness reports, compaction artifacts — and before mutating any durable hub resource (record a version first).
---

# Serai Receipts And Versioning

## Overview

Serai has **two append-only ledgers** that together answer "what happened" and "can we undo it":

- **Receipts** — the audit trail. Every meaningful tool call writes a receipt (envelope / summary / raw-I/O tiers, see ADR 0017 for visibility). Read-only checks can skip a full receipt but write a compact `policy_decision_events` row retained 90 days. Receipts are **not** memories; do not confuse them.
- **Resource versions + checkpoints** — the reversibility layer. Mutations to memories, skills, context sources, MCP connections, integrations, tool catalog entries, workflow state, harness profiles, agent identities, soul/seat profiles all create immutable `resource_versions` entries. A checkpoint is a named anchor across N resource kinds; rollback is planned, approval-gated, and writes new `restore` versions instead of deleting newer history.

This skill is the canonical entry point for both ledgers.

## When to use

Load this skill when:

- the user asks "what happened" / "show audit" / "what did you do" — render the receipt timeline;
- the agent must record a receipt manually (rare — `hook-posttool` and the governed router do it automatically, but a manual receipt is needed for non-hook events);
- any durable hub resource is about to change — record a resource version **before** the change so rollback is possible;
- the agent or user wants to name a checkpoint (`"save state before this migration"`, `"checkpoint everything"`);
- a rollback is requested (`"undo that"`, `"go back to last green"`) — always plan first, never execute blindly;
- compaction is approaching and a compaction artifact must be created;
- a harness run report must be ingested (post-run summary from an external harness like Echidna, Forge, or a CI bundle).

## Core operations

### Receipts — list and inspect

CLI:

```bash
hub receipts --json
hub receipt  --subject "<short summary>" --content '<bodyJson>' --json
```

MCP:

```json
{"tool":"hub_record_receipt","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","toolName":"<toolSlug>","riskLevel":"read","status":"executed","input":{},"output":{}}}
```

Receipts have three visibility tiers — envelope / summary / raw-I/O (ADR 0017). Raw needs an explicit grant or owning-seat match; the context bundle redacts marked receipts accordingly. Do not echo raw payloads back to the user when the bundle marked them redacted.

### Resource versions — list and record

CLI:

```bash
hub versions --json
hub version  --resourceKind <memory|skill|context-source|mcp-connection|integration|tool|workflow-state|harness-profile|agent-identity|soul-profile|seat-profile|agent-registration> --resourceId <id> --name "<resource name>" --description "<change summary>" --content '<snapshotJson>' --json
```

MCP:

```json
{"tool":"hub_list_versions","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>"}}
{"tool":"hub_record_resource_version","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","resourceKind":"memory","resourceId":"<id>","resourceName":"<resource name>","snapshot":{},"changeSummary":"<summary>"}}
```

Each version stores the resource kind, resource id, monotonic version number, operation (`create` / `update` / `restore`), content hash, actor, source receipts, and change summary. The hash is what makes the ledger tamper-evident later.

### Checkpoints — create and plan rollback

CLI:

```bash
hub checkpoint     --name "<checkpoint name>" --resourceKind memory,skill,context-source --json
hub rollback-plan  --checkpointId <checkpointId> --json
```

MCP:

```json
{"tool":"hub_create_checkpoint","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<checkpoint name>","resourceKinds":["memory","skill"]}}
{"tool":"hub_plan_checkpoint_rollback","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","checkpointId":"<checkpointId>"}}
```

`rollback-plan` returns the per-resource intended restore versions and whether each is read/write/destructive. **Execution is approval-gated** for write/destructive contexts — it does not just run. The actual restore step writes new `restore` versions; it never deletes newer history.

### Compaction artifacts

CLI:

```bash
hub compaction-artifact --surface <surface> --subject "<headline>" --content '<bodyJson>' --sourceReceipt <receiptId>[,<receiptId2>...] --json
```

MCP:

```json
{"tool":"hub_create_compaction_artifact","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","headline":"<headline>","body":{},"sourceReceiptIds":["<receiptId>"]}}
```

`--sourceReceipt` (CLI) / `sourceReceiptIds` (MCP) is **REQUIRED** — at least one source receipt id must be supplied. A compaction artifact compacts real receipts, so the CLI rejects sourceless calls with `compaction-artifact requires --sourceReceipt with at least one source receipt id.` before creating an artifact.

A compaction artifact captures the state the agent wants to preserve through a context compaction: open threads, in-flight decisions, the operating brief snapshot. Pair with a Soul/Crew `compaction-note` evolution event (see [`serai-souls-and-crew`](../serai-souls-and-crew/SKILL.md)) when the persona shifted.

### Harness run report ingestion

CLI:

```bash
hub harness-report --resourceId <runId> --content '<reportJson>' --json
```

MCP:

```json
{"tool":"hub_ingest_harness_run_report","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","runId":"<runId>","report":{}}}
```

Use for post-run summaries from external harnesses (CI, Forge / Echidna, simulation runs). The hub stores the report alongside the run and indexes findings as receipts.

## Boundaries

- **Receipts are not memories.** A receipt records *that an action happened*; a memory records *a durable fact*. Do not write to memory just because you wrote a receipt — and vice versa. (See [`serai-memory`](../serai-memory/SKILL.md).)
- **Version before mutating, not after.** Recording a version after the fact loses the pre-state. Either record before, or recompute from the previous head if you have it.
- **Rollback is planned, then approved.** Calling `plan_checkpoint_rollback` is safe and idempotent. Executing the restore is an approval-gated write — route through [`serai-approvals`](../serai-approvals/SKILL.md).
- **Never delete newer history to roll back.** The ledger is append-only by contract. `restore` versions are new entries; they reference the snapshot they restored from, but they do not erase the intervening versions. Anyone reading the timeline can see the dip and the recovery.
- Do not pass raw secrets in receipts. Use `vault://` refs and mark the receipt as `raw-io` so it gets redacted by default ([`serai-encryption-vault`](../serai-encryption-vault/SKILL.md)).
- Receipt hashes are tamper-evident. Do not edit or alter past receipt fields — append corrections as new receipts referencing the original by id.

## References

- ADR 0006 — Receipts, Approvals, And Audit (receipts as separate trust layer, hashes for tamper-evidence).
- ADR 0009 — Feature Versioning And Checkpoints (append-only ledger, planned rollback, no destructive delete).
- ADR 0017 — Multi-Seat Sharing Model (3-tier receipt visibility: envelope / summary / raw-I/O).
- Sibling sub-skills: [`serai-approvals`](../serai-approvals/SKILL.md) (rollback approval path), [`serai-memory`](../serai-memory/SKILL.md), [`serai-souls-and-crew`](../serai-souls-and-crew/SKILL.md) (compaction recovery).
