# Agent Surfaces

Serai serves agents first. The human web app is the control plane, not the primary execution endpoint.

Every surface follows the same execution boundary: the connected external LLM agent drives reasoning and planning; Serai does not run a proprietary model or background planner. The hub returns context, policy, mem0-backed memory provider state, tool routes, receipts, approvals, versions, and checkpoints.

Agents should read `agent-first` / `hub_get_agent_first_contract` at session start before assuming the hub can act autonomously.

## CLI Plus Skill

Use for:

- Codex
- Claude Code
- Cursor and terminal-first runners
- scripts and local automation

These clients should load the skill package and call the CLI for context, hook events, receipts, memory candidates, and skill candidates.

They should start with the one-call `session-start` bootstrap (contract + identity + frame + SessionStart decision). The individual `agent-first` / `identify-agent` / `context-frame` verbs remain as the legacy fallback for older hub builds.

On first run, they should also call `mem0-status`, bootstrap mem0 if missing, and offload safe seed memories before normal task work.

They should also read `soul` from the context bundle when the user enables a persona profile. Soul shapes style and continuity; it does not replace the agent identity or policy.

## Hybrid Runtime

Use for:

- Hermes
- OpenClaw
- long-running programmable runtimes

These clients should still use CLI or MCP for authoritative policy and receipt calls, but they should also emit heartbeat or webhook events when available. Heartbeats help Serai know which runtime is live and prevent stale shared workflow state.

Hybrid runtimes should keep mem0 bootstrap/offload in middleware or first-session setup so long-running agents do not drift into local-only memory.

## MCP

Use for:

- ChatGPT Desktop
- Claude Desktop
- Flowly
- any MCP-compliant client

These clients should call MCP tools directly. The MCP server exposes the same core concepts as the CLI: context, tool catalog, hook events, approvals, receipts, memory, skill proposals, skill application checkpoints (`hub_record_skill_application`, the MCP twin of `hub skill-apply`), context sources, and encryption posture.

They should start with the one-call bootstrap `hub_session_start` (contract + identity + context frame + SessionStart decision in a single round-trip). The individual verbs (`hub_get_agent_first_contract`, `hub_identify_agent`, `hub_get_context_frame`) remain as a legacy fallback for older hub builds.

MCP clients should use `hub_get_memory_provider`, `hub_bootstrap_mem0_agent`, `hub_plan_memory_offload`, and `hub_record_memory_offload_candidate` for the same mem0 MVP memory path.

MCP clients can call `hub_get_soul_context` directly when recovering from compaction or when a desktop session starts without the full bundle.

## Web

Use for humans:

- inspect receipts and hashes
- approve gated actions
- review memory and context sources
- promote skill candidates
- manage integrations, seats, workspace, and project settings

Agents should not treat the web dashboard as the automation API.

## Identity Contract

Every agent should identify before relying on shared context — normally as part of the one-call bootstrap (`hub session-start` / `hub_session_start`), or via the legacy `identify-agent` / `hub_identify_agent` fallback on older hub builds. The hub returns the canonical label, runtime family, connection mode, fallback modes, and heartbeat/webhook recommendation.

## Scope-Field Matrix

Use ids, never display names, wherever a caller must supply scope. A bound-repo filesystem MCP call is the exception: omit all three scope fields and let the server derive them.

| Surface / transport | `workspaceId` | `projectId` | `actorId` |
|---|---|---|---|
| Codex, Claude Code, or Cursor via CLI + skill | must-supply from `.serai/config.json` | must-supply from `.serai/config.json` | derived-from-token; omit `--actor` |
| Codex, Claude Code, or Cursor via filesystem MCP in a bound repo | derived-from-binding; rejected-if-mismatched | derived-from-binding; rejected-if-mismatched | derived-from-token; rejected-if-mismatched |
| ChatGPT Desktop, Claude Desktop, Flowly, or another non-filesystem MCP client | must-supply authenticated id | must-supply authenticated id, or omit for global scope | must-supply authenticated id |

The bound-repo behavior is enforced in `apps/mcp-server/src/repo-binding.ts`: `applyMcpRepoBinding` injects the binding's workspace (when present) and always injects its project. `assertMcpRepoBindingInput` in `apps/mcp-server/src/auth.ts` rejects explicit workspace or project values that disagree with that binding; `authenticateMcpRequest` derives workspace and actor from verified token claims and rejects claim mismatches. In the token-authenticated published schema, `SERVER_SCOPE_KEYS` in `apps/mcp-server/src/published-schema.ts` removes `workspaceId`, `actorId`, and `hubToken` from ordinary agent-facing tools.

## Connectivity Summary

Use this as the per-surface lookup when picking the primary path:

- Codex, Claude Code, and Cursor: CLI + skill as the primary path, MCP as fallback.
- ChatGPT Desktop, Claude Desktop, and Flowly: MCP as the primary path. Flowly
  also loads the managed Serai skill package from `~/.flowly/skills`.
- Hermes and OpenClaw: hybrid — CLI/MCP for authoritative tool decisions plus heartbeat/webhook events for session continuity.

Do not rely on webhooks alone. Webhooks and heartbeats improve liveness and missed-event recovery, but every meaningful action still needs a pre-tool policy call and a post-tool receipt.
