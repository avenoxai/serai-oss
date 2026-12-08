---
name: serai-handoffs
description: Move work and resources across Serai seats, crews, and surfaces; share, promote, and credit resources; watch live activity in the war room. Use for handoffs, crew/workspace shares, policy-gated promotions, TTL raw-access grants, and "what's everyone doing right now".
---

# Serai Handoffs

## Overview

Handoffs cover **resource sharing** across the four-axis audience model (ADR 0017) and **session handoff** across surfaces. The same primitives are used by the war room (ADR 0019) to gate cross-seat raw expansion.

Four resource audiences (ResourceAudience):

- `seat-private` — visible only to the owning seat (auto-shared across that human's own surfaces by `ownerId`).
- `seat-crew` — visible to a named resource crew (a group of seats, distinct from the ADR 0012 seat-profile / agent-registration crew).
- `project-shared` — visible to anyone with access to the project.
- `workspace-shared` — visible across the whole workspace.

Beyond audiences, **`ResourceShareGrant`** is a TTL overlay (cross-org, time-boxed): read/use 7d, raw-receipt I/O 24h, hard max 30d. Grants are revocable and audited; the governed tool entry promotes, never the underlying credential.

Promotions (broadening to a wider audience) are **policy-gated**. A non-admin broadening to `workspace-shared` requires approval ([`serai-approvals`](../serai-approvals/SKILL.md)) and runs through an approve-and-apply path. Nothing is silently overwritten.

The **war room** is the live activity projection: every governed `hub_invoke_tool` call emits a safe-envelope event to a private project channel via Supabase Realtime; same-seat viewers see raw inputs, cross-seat viewers see the safe envelope only.

## When to use

Load this skill when:

- the agent must open or load a **handoff** (a packaged set of context + receipts + open threads handed to another seat or surface);
- a resource needs to be **promoted** (broaden audience) or **demoted** (narrow it) — promotion may need approval;
- a **share grant** is needed (time-boxed cross-org or cross-workspace), or an existing grant must be revoked;
- a contribution should be **credited** (skill co-authorship, doc edits, memory provenance) — see the evidence-first de-dup model in ADR 0017;
- a **resource crew** (group of seats for `seat-crew` audience) must be created or have members added;
- live activity should be **emitted** to the war room or a **snapshot** must be fetched (live items + last 250 events or 60 minutes).

## Core operations

### Handoff — open and load

CLI:

```bash
hub handoffs     --json
hub handoff-open --surface <surface> --subject "<short title>" --content '<packageJson>' --targetSurface <surface> --targetActor <actorId> --json
hub handoff-load --resourceId <handoffId> --json
```

MCP:

```json
{"tool":"hub_open_handoff","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","title":"<short title>","package":{},"targetSurface":"<surface>","targetActorId":"<actorId>"}}
{"tool":"hub_load_handoff","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","handoffId":"<handoffId>"}}
```

A handoff package can include receipt ids, run state, the active goal, the operating brief, and any context anchors. `load` rehydrates the package into the loader's session.

### Promote a resource (broaden audience)

```bash
hub promote-resource --resourceKind <memory|skill|receipt|tool|context-source|document|fact|integration|mcp-connection> --resourceId <id> --toAudience <seat-private|seat-crew|project-shared|workspace-shared> --crewId <crewId> --subject "<reason>" --json
```

```json
{"tool":"hub_promote_resource","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","resourceKind":"memory","resourceId":"<id>","toAudience":"workspace-shared","crewId":"<crewId>","reason":"<reason>"}}
```

`crewId` is required only for `seat-crew`. Non-admin broadening to `workspace-shared` returns `needs_approval` from the Cedar engine — route through [`serai-approvals`](../serai-approvals/SKILL.md) and then call:

```bash
hub approve-promotion --resourceId <promotionId> --decision approve --json
```

```json
{"tool":"hub_approve_resource_promotion","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","promotionId":"<promotionId>","decision":"approve"}}
```

Approve writes the audience binding atomically and writes its own receipt — the approve-and-apply path is one transaction so audit history cannot diverge.

### Share grants — cross-org, time-boxed

```bash
hub grant-share  --resourceKind <kind> --resourceId <id> --granteeWorkspace <wsId> --granteeOwner <userId> --permission <read|use|write|raw-io> --ttlMinutes 10080 --subject "<purpose>" --json
hub revoke-share --resourceId <grantId> --subject "<reason>" --json
```

```json
{"tool":"hub_grant_resource_share","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","resourceKind":"document","resourceId":"<id>","granteeWorkspaceId":"<wsId>","granteeUserId":"<userId>","grantKind":"read","ttlSeconds":604800,"purpose":"<purpose>"}}
{"tool":"hub_revoke_resource_share","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","grantId":"<grantId>","reason":"<reason>"}}
```

TTL limits: `read` / `use` / `write` max 7 days, `raw-io` max 24 hours, hard ceiling 30 days. Grants are audited; the governed tool entry is the bridge — raw credentials never traverse the grant.

### Record a contribution (evidence-first attribution)

```bash
hub record-contribution --name "<skill name>" --content "<contribution summary>" --sourceReceipt "<receipt_id>" --subject "<short note>" --json
```

```json
{"tool":"hub_record_skill_contribution","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","resourceKind":"skill","resourceId":"<id>","contributorActorId":"<actorId>","sourceReceiptIds":["<receipt_id>"],"note":"<short note>"}}
```

Contributions use the evidence-first model: the `canonicalKey` (hash of normalized name + trigger + tool sequence + compatibility + support files) drives many-to-many contributor attribution. Same key + same content → attach co-author. Same key + different content → variant. Semantically similar → merge-into-umbrella review. Otherwise → new umbrella. **Nothing is silently overwritten.**

### Resource crews (seat-crew audience target)

```bash
hub create-crew      --name "<crew name>" --content "<description>" --json
hub add-crew-member  --crewId <crewId> --ownerId <ownerUserId> --memberId <memberId> --json
```

`--crewId` and `--ownerId` are both required; `--memberId` and `--role` are optional. Each verb is one governed call (`hub.create_resource_crew`, `hub.add_resource_crew_member`): under the default posture it prints a `needs_approval` envelope and exits 1 with nothing written; re-run with `--approvalId <approvalId>` or `hub invocation-resume --handle <resumeHandle>`.

```json
{"tool":"hub_create_resource_crew","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<crew name>","description":"<description>"}}
{"tool":"hub_add_resource_crew_member","arguments":{"workspaceId":"<workspaceId>","actorId":"<actorId>","crewId":"<crewId>","ownerId":"<ownerUserId>","memberId":"<memberId>"}}
```

This crew is **distinct** from the seat-profile / agent-registration crew in [`serai-souls-and-crew`](../serai-souls-and-crew/SKILL.md). Resource crews are sharing targets; seat-profile crews are persona / operating-on-behalf-of context.

### War room — emit and snapshot

```bash
hub war-room-emit     --surface <surface> --warEventType <tool_call_started|tool_call_completed|approval_requested|approval_decided|handoff_opened|handoff_loaded|checkpoint_created|session_started|session_ended> --title "<headline>" --input '<safePayloadJson>' --json
hub war-room-snapshot --json
```

```json
{"tool":"hub_emit_war_room_event","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","kind":"tool_call_started","headline":"<headline>","safePayload":{}}}
{"tool":"hub_war_room_snapshot","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
```

Emission is normally automatic from the tool-execution chokepoint (`invokeToolThroughHub`) — you only emit manually for non-tool events worth surfacing on the live feed. The 8 event kinds are: `tool_call_started`, `tool_call_completed`, `approval_requested`, `approval_decided`, `handoff_opened`, `handoff_loaded`, `checkpoint_created`, `session_started`. The live window is 60 minutes; the stale marker fires at 15 minutes of inactivity; snapshot returns active live items + the last 250 events or 60 minutes (whichever is smaller) with `since_sequence` catch-up.

## Boundaries

- **War-room broadcasts carry only safe envelopes.** Never put raw tool input/output in `safePayload`. The hub deep-strips, but the contract is "you pre-redact, the hub enforces". Raw lives behind `payloadRef` (`encrypted_payloads`) and is expanded only per-viewer: same-seat (owner match) or active raw-io grant.
- **Promotions are governed, not silent.** Non-admin broadening to `workspace-shared` returns `needs_approval`. Approve-and-apply is one transaction — do not script around it.
- **Demotion never deletes content, only audience.** Narrowing audience preserves the resource; it just makes it less visible. The resource version ledger ([`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md)) records the audience change.
- **Cross-org sharing is a TTL grant, not an audience.** Don't try to set `audience: external-workspace`. Use `grant-share` with a TTL.
- **Resource crews ≠ seat-profile crews.** Resource crews are sharing targets; seat-profile crews are operating-on-behalf-of context. Different ADRs (0017 vs 0012), different tables, different concepts.
- **Contributions are evidence-first.** Always cite a source receipt; no receipt → no durable attribution.
- **Handoffs are not delegations.** A delegation is "do this work for me" ([`serai-workflows`](../serai-workflows/SKILL.md) `delegate`); a handoff is "here's the context you need to pick up". Sometimes you do both; the receipts link.

## References

- ADR 0017 — Multi-Seat Sharing Model (`ResourceAudience`, `ResourceShareGrant`, 3-tier receipt visibility).
- ADR 0019 — War Room (Supabase Realtime private broadcast, safe envelope, per-viewer raw expansion).
- Sibling sub-skills: [`serai-souls-and-crew`](../serai-souls-and-crew/SKILL.md) (different crew concept), [`serai-approvals`](../serai-approvals/SKILL.md) (promotion approvals), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md) (audience version-ledger), [`serai-workflows`](../serai-workflows/SKILL.md) (delegate vs handoff distinction).
