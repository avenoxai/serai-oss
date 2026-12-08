---
name: serai-projects-and-workspaces
description: Operate Serai workspaces, projects, members, seats, agent identities, and hub tokens. Use for project/workspace switching or renames, member invites and role changes, agent bindings and revocations, token rotation, or resolving the active scope, seat permission, and agent identity.
---

# Serai Projects And Workspaces

## Overview

Every durable object in Serai belongs to a **workspace**; most operational objects can be **global** to the workspace or **project-scoped**. Humans hold seats inside a workspace (`owner`, `admin`, `editor`, `operator`, `viewer`); agents are non-human identities bound to a seat by an `AgentRegistration`. Renaming projects or workspaces never breaks receipts, hooks, skills, or `.serai/config.json` markers because internal IDs are stable.

This skill governs the lifecycle of those primitives plus the short-lived hub-token JWTs used to satisfy Supabase RLS from the CLI.

## When to use

Load this skill when:

- the user's phrasing implies a scope change (`"switch to the marketing project"`, `"rename this workspace"`, `"what project are we in"`);
- a new teammate must be invited, an existing seat's role must change, or someone must be removed (`disable`, never delete — disabling preserves audit history);
- a new agent identity must be bound to a seat, or an existing `AgentRegistration` must be revoked (e.g. after a token leak);
- you need to inspect what agents are currently connected, who's on heartbeat, and which surfaces they came from;
- a write call needs a Postgres-side hub-token JWT (`SERAI_HUB_TOKEN_SECRET` → bearer) and you must mint one;
- the agent needs to print or render a status overview (workspace + project counts + active agents + pending approvals).

## Core operations

### Workspace status overview

CLI:

```bash
hub status --surface <surface> --json
```

MCP: no dedicated `hub_status` tool — the same totals are returned in pieces by `hub_get_context_frame` and the list calls below. Prefer the context frame for overview rendering on desktop surfaces.

### List projects in a workspace

CLI:

```bash
hub projects --json
```

MCP: project listing is folded into `hub_get_context_frame`; there is no standalone `hub_list_projects` tool today.

### List members and seats

CLI (`seats` and `members` are aliases):

```bash
hub members --json
hub seats   --json
```

MCP:

```json
{"tool":"hub_list_members","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
```

### Invite a member

CLI:

```bash
hub invite-member --role <owner|admin|editor|operator|viewer> --email "<teammate@example.com>" --json
# or --userId <auth_user_uuid> when the human already has a Supabase auth account
```

MCP:

```json
{"tool":"hub_invite_member","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","role":"editor","inviteEmail":"<teammate@example.com>"}}
```

Invitations land in a `pending` state. The invited human signs in via `/login`, accepts, and `handle_new_user` resolves the seat.

### Activate, change role, or disable a member

CLI:

```bash
hub activate-member --memberId <memberId> --userId <auth_user_uuid> --json
hub change-role    --memberId <memberId> --role <owner|admin|editor|operator|viewer> --json
hub disable-member --memberId <memberId> --reason "<short reason>" --json
```

MCP:

```json
{"tool":"hub_activate_member","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","memberId":"<memberId>","userId":"<auth_user_uuid>"}}
{"tool":"hub_change_member_role","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","memberId":"<memberId>","role":"editor"}}
{"tool":"hub_disable_member","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","memberId":"<memberId>","reason":"<short reason>"}}
```

Disable, never delete. Disable preserves the seat in audit history; disabled seats cannot mint tokens or run new actions but their receipts stay intact. Re-enabling is an `activate-member` call.

### Agent directory + heartbeat

CLI:

```bash
hub agents --json
hub agent-heartbeat --surface <surface> --session <sessionId> --presence <online|idle|offline> --json
```

MCP:

```json
{"tool":"hub_list_agents","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
{"tool":"hub_agent_heartbeat","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","sessionId":"<sessionId>","presence":"online"}}
```

Hybrid runtimes (Hermes, OpenClaw) should send heartbeats from middleware. CLI/MCP-only surfaces can skip heartbeats — every meaningful action still records a receipt regardless.

### Bind or revoke an agent registration

CLI:

```bash
hub bind-agent      --resourceId <seatProfileId> --session <sessionId> --expiresAt "<iso8601>" --json
hub revoke-binding --resourceId <registrationId> --subject "<reason>" --json
```

Each is one governed tool call (`hub.bind_agent_to_seat` / `hub.revoke_agent_registration`): under the default posture it prints a `needs_approval` envelope and exits 1 with nothing written; re-run with `--approvalId <approvalId>` or `hub invocation-resume --handle <resumeHandle>`.

MCP:

```json
{"tool":"hub_bind_agent_to_seat","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","seatProfileId":"<seatProfileId>"}}
{"tool":"hub_revoke_agent_registration","arguments":{"workspaceId":"<workspaceId>","registrationId":"<registrationId>","actorId":"<actorId>","reason":"<reason>"}}
```

The agent inherits the bound seat's role. Revoking a registration is the right move after a token leak, a machine handoff, or when the human ends an "operating on behalf of" relationship.

### Mint a hub token (short-lived JWT)

CLI:

```bash
hub hub-token --userId <auth_user_uuid> --expiresInSeconds 900 --json
```

MCP:

```json
{"tool":"hub_create_hub_token","arguments":{"workspaceId":"<workspaceId>","actorId":"<actorId>","userId":"<auth_user_uuid>","expiresInSeconds":900}}
```

The token is a Supabase-compatible bearer. Use it as the Authorization header so Postgres RLS sees `auth.uid()`. Requires `SERAI_HUB_TOKEN_SECRET` or `SUPABASE_JWT_SECRET`. Default expiry is short on purpose — never persist these.

## Boundaries

- Do not invent or assume project IDs. Look them up with `projects` or `status`. Cross-workspace project references are a smell.
- Do not pass raw OAuth or API credentials to `invite-member` — `email` or `userId` is the only contract. Provider linkage is handled at `/login`.
- Do not rotate or rebind an agent without a clear reason in the receipt (`subject`/`reason`). Silent re-binds break audit.
- Do not call `disable-member` to "remove" someone — disabling is the contract; the seat row survives for audit.
- Do not mint hub-tokens with long expiries to dodge re-auth. The 900-second default exists because token leakage = total blast radius for the bound seat (per the per-user token decision).
- Workspace renames are safe; they do **not** change `workspaceId`. Skill bundles and `.serai/config.json` markers reference the ID, not the display name.

## References

- ADR 0002 — Workspace, Project, And Scope (the shape of `workspace_id`/`scope`/`project_id`).
- ADR 0012 — Seat Profiles And Agent Registrations (the binding contract).
- ADR 0017 — Multi-Seat Sharing Model (`ResourceAudience` and seat-vs-crew distinction).
- `docs/AUTH_SETUP.md` — provider wiring (`handle_new_user` provisions a workspace + owner seat + default project on every signup).
- Sibling sub-skills: [`serai-souls-and-crew`](../serai-souls-and-crew/SKILL.md) (seat-profile events + persona continuity), [`serai-handoffs`](../serai-handoffs/SKILL.md) (resource sharing beyond seat-private).
