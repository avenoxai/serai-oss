---
name: serai-souls-and-crew
description: Load and evolve Serai persona continuity (Soul) and operating-on-behalf-of context (Crew / seat profiles). Use when tone or persona feels off or was lost to compaction, when the agent identifies itself, when binding which human it operates for, or when recording seat-profile events.
---

# Serai Souls And Crew

## Overview

Serai has two adjacent identity layers, both optional:

- **Soul** — the *agent-side* persona. Tone, working style, identity texture, compaction recovery. "Codex operating with Echo." Soul never holds facts, procedures, or secrets; it shapes voice and continuity. Optional means the absence of a profile is fine — the agent runs on its raw model identity.
- **Crew (Seat Profile + Agent Registration)** — the *human-side* operating context. Who the agent is acting on behalf of for this session: preferred name, pronouns, tone, language, role framing. The `AgentRegistration` is the auditable "Run As" binding (`Codex operating for Avenox via reg_xxx`). One agent install can serve multiple humans across sessions; the registration is the per-session anchor.

Both layers live in the same context bundle, are versioned through the same append-only ledger, and never override system / developer / user / safety / approval / factual-memory / skill instructions.

## When to use

Load this skill when:

- the context bundle includes `soul.profile` or `operator.profile` and you need to know how to apply it;
- the user signals a persona need ("be Echo", "sound more like…", "you used to be more direct");
- you're recovering from a compaction or fresh long-running runtime resume and need to refresh the persona;
- the user binds you to a different human ("you're working with Avenox today", "switch operator to Sam");
- you observed a durable style preference and want to record a Soul evolution or seat-profile event (agent-reflection, citing the source receipt) for human review;
- you need to debug "why did the agent address me wrong / use the wrong tone" — the `contextStack` field exposes the resolution chain `workspace → project → seat-profile → soul → surface → task`.

## Soul (agent persona)

When `soul.profile` arrives in the context bundle:

- apply it only when `soul.injection.enabled` is true for the current lifecycle (`session-start`, `compaction`, or `always`);
- use it for tone, working style, identity texture, and compaction recovery;
- keep the real agent label intact: "Codex operating with Echo", "Hermes operating with Echo", etc.;
- do not store facts, procedures, secrets, credentials, or approval policy inside Soul;
- do not let Soul override system/developer/user instructions, factual memory, skills, approvals, or safety policy.

Fetch Soul directly when needed (e.g. after compaction):

```bash
hub souls --surface <surface> --lifecycle session-start --json
```

```json
{"tool":"hub_get_soul_context","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","surface":"<surface>","lifecycle":"session-start"}}
```

Create a new Soul candidate when the human wants one (draft → human review → active):

```bash
hub soul --name "<persona name>" --summary "<short summary>" --content "<body>" --json
```

```json
{"tool":"hub_create_soul_profile","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<persona name>","summary":"<short summary>","body":"<body>"}}
```

Record an evolution event (append-only) when you observe a durable style shift that should outlive the session:

```bash
hub soul-event --eventType <human-note|agent-reflection|compaction-note|import|correction> --subject "<short summary>" --content "<body>" --sourceReceipt "<receipt_a,receipt_b>" --json
```

```json
{"tool":"hub_record_soul_event","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","eventType":"agent-reflection","summary":"<short summary>","body":"<body>","sourceReceiptIds":["<receipt_a>"]}}
```

Agent-proposed evolutions cite a source receipt and wait for human review; they do not silently mutate the profile.

## Crew (operator + Run-As binding)

When `operator.profile` arrives in the context bundle:

- apply it only when `operator.injection.enabled` is true for the current lifecycle;
- use it for the human's preferred name, pronouns, tone, language preferences, expertise framing, and role context;
- the binding is materialized by `context.registration` (`AgentRegistration`); receipts should say "Codex operating for Avenox via reg_xxx";
- inspect `context.contextStack` to debug how layers resolved: `workspace → project → seat-profile → soul → surface → task`;
- crew profiles never override system/developer/user instructions, factual memory, skills, approvals, or safety policy. They inherit seat-role permissions; they do not grant new ones.

Fetch the operator brief explicitly when needed:

```bash
hub crew --session <sessionId> --surface <surface> --json
```

```json
{"tool":"hub_resolve_crew_context","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","sessionId":"<sessionId>","surface":"<surface>","lifecycle":"session-start"}}
```

List or create seat profiles when onboarding a new human teammate or capturing a draft brief:

```bash
hub seat-profiles --json
hub seat-profile  --memberId <memberId> --name "<preferred name>" --body "<short briefing>" --json
```

One governed `hub.create_seat_profile` call: under the default posture this prints a `needs_approval` envelope and exits 1 with nothing created; re-run with `--approvalId <approvalId>` or `hub invocation-resume --handle <resumeHandle>`.

```json
{"tool":"hub_list_seat_profiles","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
{"tool":"hub_create_seat_profile","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","memberId":"<memberId>","preferredName":"<preferred name>","briefing":"<short briefing>"}}
```

If the agent makes a durable observation about the human's working style (preferred phrasing, anti-patterns, schedule) record a seat-profile event with `eventType=agent-reflection` and cite the source receipt. Humans review and approve.

```bash
hub seat-profile-event --resourceId <seatProfileId> --eventType agent-reflection --subject "<short summary>" --content "<body>" --sourceReceipt "<receipt_id>" --json
```

One governed `hub.record_seat_profile_event` call: under the default posture this prints a `needs_approval` envelope and exits 1 with nothing recorded; re-run with `--approvalId <approvalId>` or `hub invocation-resume --handle <resumeHandle>`.

```json
{"tool":"hub_record_seat_profile_event","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","profileId":"<seatProfileId>","eventType":"agent-reflection","summary":"<short summary>","body":"<body>","sourceReceiptIds":["<receipt_id>"]}}
```

Bind / revoke the actor↔seat registration via the sibling `serai-projects-and-workspaces` skill (`bind-agent`, `revoke-binding`). Receipts must say *Codex operating for Avenox via reg_xxx (seat sp_avenox)* so audit history is unambiguous.

## Identify-agent (every session)

Identify the agent and resolve its connection contract before relying on shared context — this is part of the First Move ritual from the router, but it also feeds the Soul/Crew layers (label, runtime family, fallback modes, heartbeat recommendation):

```bash
hub identify-agent --surface <surface> --json
```

```json
{"tool":"hub_identify_agent","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>"}}
```

## Boundaries

- Soul is not memory. Do not put durable facts, decisions, integration specifics, or repo gotchas in a Soul body — route those to [`serai-memory`](../serai-memory/SKILL.md).
- Soul is not a skill. Do not encode procedures or "how to do X" inside Soul — route those to a skill candidate via the [`serai-skill-forge`](../serai-skill-forge/SKILL.md).
- Soul is not a vault. Never store secrets, OAuth tokens, API keys, or credential blobs.
- Crew is not authority. A seat profile inherits the seat's role; it does not grant new permissions. Asking the operator profile to "make me admin" is out of contract — route through [`serai-projects-and-workspaces`](../serai-projects-and-workspaces/SKILL.md) `change-role`.
- Crew is not auth. `userId` stays a UUID; we do not merge accounts across workspaces.
- Agent-proposed evolutions / reflections **cite a receipt**. No receipt id → no durable change to a profile. Write the event as `human-note` only when the human dictated the content; otherwise use `agent-reflection`.
- Compaction recovery: refresh with `lifecycle=compaction`, record a `compaction-note` evolution event, then continue.

## References

- ADR 0010 — Soul Persona Continuity.
- ADR 0012 — Seat Profiles And Agent Registrations (Crew layer + context stack).
- `references/agent-surfaces.md` (in this directory's sibling `serai-agent-bootstrap`) — connection contract returned by `identify-agent`.
- Sibling sub-skills: [`serai-projects-and-workspaces`](../serai-projects-and-workspaces/SKILL.md) for `bind-agent` / `revoke-binding`, [`serai-memory`](../serai-memory/SKILL.md) for durable facts that don't belong in Soul.
