---
name: serai-triggers-events
description: Register Serai triggers (webhooks, scheduled fires, code-managed triggers) and inspect inbound events. Use for "set up a webhook", "fire when X happens", recurring schedules, "what fired recently", or orphaned-trigger checks. Triggers are ingress; runs and tools are egress.
---

# Serai Triggers And Events

## Overview

Triggers describe **what can fire** (a webhook URL, a scheduled cron, a code-managed observer, or an agent-emitted event) and inbound events describe **what did fire**. Together they're the ingress half of Serai's automation surface — the egress half is runs ([`serai-workflows`](../serai-workflows/SKILL.md)) and tool invocations ([`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md)).

A trigger has:

- a `kind` (`manual`, `webhook`, `schedule`, `app-event`, `gardener-pass`);
- a `managedBy` (`code` for compiled / TypeScript registrations, `ui` for surface-driven registrations);
- a `sourceProvider` + `sourceEvent` pair (e.g. `github` + `pull_request`, `stripe` + `payment.succeeded`);
- optional `safeConfig` (non-secret config; secrets stay in vault refs);
- a target — usually a tool name or a run template.

An inbound event has a `triggerId` (or is `orphaned` if no trigger matches), a `sourceProvider`, a `sourceEvent`, an optional `externalEventId` and `idempotencyKey`, the payload (encrypted at rest), a `safePayload` (redacted, agent-visible), and a `status` (`received`, `queued`, `dispatched`, `failed`, `discarded`).

## When to use

Load this skill when:

- the user wants to set up a webhook target (GitHub, Stripe, Linear, Slack, internal app);
- a scheduled trigger must be added (the schedule is a trigger; the recurring run is created by [`serai-workflows`](../serai-workflows/SKILL.md));
- a code-managed observer needs to be registered (a function in the repo that should appear as a trigger surface);
- the agent or user wants to inspect what fired recently (`"what's in the inbox", "any webhooks today", "is that GitHub hook landing"`);
- an inbound event was received externally and must be recorded into Serai (the `agent-event` and `inbound-event` paths);
- an event came in but didn't match any trigger — `orphaned: true` queries surface those.

## Core operations

### List triggers

CLI:

```bash
hub triggers --sourceProvider <provider> --sourceEvent <event> --triggerStatus <active|paused|orphaned|archived> --triggerManagedBy <code|ui> --triggerKind <manual|webhook|schedule|app-event|gardener-pass> --limit 50 --json
```

MCP:

```json
{"tool":"hub_list_triggers","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","filter":{"sourceProvider":"<provider>","sourceEvent":"<event>","status":"active","kind":"webhook"}}}
```

All filter fields are optional. Use them to scope the list when the surface has hundreds of triggers.

### Register a trigger

CLI:

```bash
hub trigger-register --surface <surface> --triggerKind <manual|webhook|schedule|app-event|gardener-pass> --triggerManagedBy <code|ui> --sourceProvider <provider> --sourceEvent <event> --name "<short name>" --title "<display>" --description "<purpose>" --codePath "<repo/path/to/file.ts>" --codeSymbol "<exportedSymbol>" --codeVersion "<git ref>" --targetToolName "<toolSlug>" --input '<safeConfigJson>' --json
```

One governed `hub.register_trigger` call: under the default posture this prints a `needs_approval` envelope and exits 1 with nothing written; re-run with `--approvalId <approvalId>` or `hub invocation-resume --handle <resumeHandle>`.

MCP:

```json
{"tool":"hub_register_trigger","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","kind":"webhook","managedBy":"code","sourceProvider":"<provider>","sourceEvent":"<event>","name":"<short name>","displayName":"<display>","description":"<purpose>","codePath":"<repo/path/to/file.ts>","codeSymbol":"<exportedSymbol>","codeVersion":"<git ref>","targetToolName":"<toolSlug>","safeConfig":{}}}
```

Field guide:

- **`kind=webhook`** — the trigger exposes an HTTP endpoint (mounted under `app.serai.run/triggers/<id>`). Pair with provider auth (signing secret in vault).
- **`kind=schedule`** — cron-shaped recurring trigger that fires runs from `serai-workflows`.
- **`kind=app-event`** — an app or connector event that the hub can match.
- **`kind=gardener-pass`** — a scheduled gardener trigger.
- **`kind=manual`** — a trigger fired explicitly by a human or agent.
- **`managedBy=code`** — registered from compiled source (versioned alongside the code).
- **`managedBy=ui`** — registered through the web UI or CLI by a human.
- **`safeConfig`** — non-secret configuration. **Secrets go to vault** ([`serai-encryption-vault`](../serai-encryption-vault/SKILL.md)); the trigger holds the `vault://` ref, not the value.

### List inbound events

```bash
hub inbound-events --triggerId <triggerId> --sourceProvider <provider> --sourceEvent <event> --inboundStatus <received|queued|dispatched|failed|discarded> --orphaned --limit 50 --json
```

```json
{"tool":"hub_list_inbound_events","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","filter":{"triggerId":"<triggerId>","sourceProvider":"<provider>","sourceEvent":"<event>","status":"received","orphaned":true}}}
```

`orphaned: true` returns events that arrived without matching a trigger — useful for forensics ("Stripe sent us a webhook but we didn't expect it" or "the trigger was archived but events still come in"). Status `received` is the standard new-event worklist.

### Record an inbound event

Two paths:

```bash
# Generic inbound event (system or external integration recording)
hub inbound-event --surface <surface> --sourceProvider <provider> --sourceEvent <event> --triggerId <triggerId> --externalEventId "<provider-eventid>" --idempotencyKey "<key>" --content '<payloadJson>' --input '<safePayloadJson>' --inboundStatus <received|queued|dispatched|failed|discarded> --json

# Agent-emitted event (the agent's own webhook target)
hub agent-event --surface <surface> --sourceEvent <event> --triggerId <triggerId> --idempotencyKey "<key>" --content '<payloadJson>' --json
```

MCP:

```json
{"tool":"hub_record_inbound_event","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","sourceProvider":"<provider>","sourceEvent":"<event>","triggerId":"<triggerId>","externalEventId":"<provider-eventid>","idempotencyKey":"<key>","payload":{},"safePayload":{},"status":"received"}}
```

Idempotency:

- `externalEventId` is the provider's own event id (`evt_xxx`, `webhook_xxx`). Deduplication is keyed by `(sourceProvider, externalEventId)`.
- `idempotencyKey` is for callers without a stable external id; use a hash of the payload + receive timestamp.

The hub stores `payload` encrypted (treated as raw-io receipt visibility) and `safePayload` in plaintext for agent consumption. If your incoming payload has secrets, **pre-redact** before passing it as `safePayload` — the hub's `BeforeEmbed` regex catches a lot but isn't exhaustive.

## Boundaries

- **No raw secrets in `safePayload`.** Pre-redact provider tokens / signing keys; route the encrypted payload through `payload`.
- **Idempotency is non-negotiable.** Always pass `externalEventId` (preferred) or `idempotencyKey`. Without it, retried deliveries create duplicate events and fan out duplicate runs.
- **`safeConfig` is non-secret only.** Trigger configs reference vault entries for signing keys, bearer tokens, and any auth material. The trigger row itself is readable broadly; the secret material is not.
- **`status` semantics matter.** `received` → accepted by the hub. `queued` → selected for dispatch. `dispatched` → consumed by a run / tool. `discarded` → intentionally ignored with reason. `failed` → handler crashed; surface for retry. Do not flip `dispatched` without producing a downstream artifact (a run start, a tool receipt, or a recorded note).
- **Code-managed triggers (`managedBy=code`) require all three code fields.** Without `codePath`, `codeSymbol`, `codeVersion`, the trigger is a stub and cannot fire. Version pinning is what prevents stale handlers from running against new payloads.
- **Triggers ≠ runs.** A trigger fires a run; the run is the durable handle (see [`serai-workflows`](../serai-workflows/SKILL.md)). Don't conflate the two — a trigger with no firing run is fine (the run was never started); a run with no trigger is fine (the agent kicked it off manually).
- **Archived triggers stop matching new events.** Old inbound events still reference the trigger by id; the timeline survives. Archive instead of delete.

## References

- `apps/cli/src/harness-hook.ts` and `apps/cli/src/index.ts` (trigger / inbound-event dispatch) — canonical handler shape.
- `supabase/migrations/<ts>_triggers_inbound_events.sql` — schema (no dedicated ADR yet; this skill is the de-facto contract until an ADR lands).
- Sibling sub-skills: [`serai-workflows`](../serai-workflows/SKILL.md) (the run side), [`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md) (the tool target side), [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md) (signing keys and credential refs).
