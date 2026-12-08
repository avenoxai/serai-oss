# Session contract details

Load only the relevant section when the router summary needs elaboration.

## First Move

**Delegate lanes — the rendered brief wins.** If your instructions arrived as a `# Serai delegation brief`, that brief is the contract and takes precedence over this section and over [Mandatory Skill Closeout](#mandatory-skill-closeout) wherever they differ. `session-start` is *intentionally* omitted for a delegate lane: scope, surface, and task already come from the brief, and a sessionless lane has no session id to bind. Closeout is the `hub hook-stop` line the brief names — on a sessionless lane that means `--skillCloseoutUnavailable no_session_scope` (a closeout-unavailable record, not a no-skill verdict), not Skill Forge ratings. Everything else here still applies: Operating Rules, governed tool routing through `hub invoke-tool`, and approvals.

Identify the operating scope before acting:

- `workspaceId`: resolved from the repo-local binding on CLI-connected surfaces — omit `--workspace`. Non-filesystem MCP clients must supply explicit authenticated scope. Bound-repo filesystem MCP is the carve-out below.
- `projectId`: resolved from the same repo-local binding — omit `--project`. Non-filesystem MCP clients may supply an explicit authenticated project or choose global scope. Bound-repo filesystem MCP is the carve-out below.
- `actorId`: the connected agent identity. **On CLI-connected surfaces you do not resolve it — omit `--actor`**: the durable agent token (`~/.serai/agent.json`) resolves the actor, and passing a conflicting `--actor` only earns a mismatch warning before the token-resolved actor wins anyway. Supply an explicit actor only on non-filesystem MCP/unbound clients, where no durable token is on disk. Durable enrollment can be reused across repositories, but never chooses their projects.
- `surface`: `codex`, `claude-code`, `hermes`, `flowly`, `openclaw`, `cursor`, `chatgpt-desktop`, `claude-desktop`, `mcp`, `cli`, or `skill`.
- `task`: the user's current unit of work in one plain sentence.
- `sessionIntent` (optional): a free-form lens for *this session* — what kind of run it is (`security review`, `docs only, no code`, `frontend polish`). Distinct from `task`: `task` is the work, `sessionIntent` biases retrieval/budget/tool-hints for the whole session. It is a soft lens (never grants access), is normalized deterministically (no LLM), and is stored under the exact workspace plus project/global scope. Bind it once at `SessionStart`; a later prompt with no intent reuses it only in that same scope. See [serai-goals](../../serai-goals/SKILL.md) for Goal vs Session Intent.

Then bootstrap exactly once. If the host-injected Serai scope line contains `bootstrap=complete`, SessionStart already ran: reuse that scoped identity/context and do **not** call it again. Otherwise make **one call**. `session-start` / `hub_session_start` returns everything the old four-step sequence produced — the agent-first contract, the resolved identity, a lean `context-frame.v1`, and the SessionStart hook decision (recorded, never acted on) — from a single context-bundle build:

CLI (filesystem surfaces: Claude Code, Codex, Hermes):

```bash
hub session-start --surface <surface> --task "<task>" --intent "<sessionIntent>" --json
```

### Filesystem MCP on a bound repo (Codex, Claude Code, Cursor via `hub mcp serve`)

Omit `workspaceId`, `projectId`, and `actorId` entirely. The filesystem MCP server derives workspace and project scope from the bound repository's `.serai/config.json`, and derives actor identity from the enrollment token. Passing a human-readable project name is display-only, not authenticated scope, and is rejected when it disagrees with the repository binding. The call inputs are only `surface`, `task`, and the optional `sessionIntent`:

```json
{"tool":"hub_session_start","arguments":{"surface":"<surface>","task":"<task>","sessionIntent":"<sessionIntent>"}}
```

### Non-filesystem MCP client (ChatGPT Desktop / Claude Desktop): explicit authenticated scope

Supply the authenticated workspace, project, and actor ids explicitly:

```json
{"tool":"hub_session_start","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","task":"<task>","sessionIntent":"<sessionIntent>"}}
```

Flowly uses this non-filesystem MCP form with `surface: "flowly"`; `hub connect --surfaces flowly`
installs the router and domain skills under `~/.flowly/skills` and registers the
surface-stamped MCP server in `~/.flowly/config.json`.

The MCP response additionally carries `recommendedToolSets` (which hub tool domains to lazy-load via `hub_load_tools`); the CLI omits it because every CLI verb is already available. `context-frame.v1` is the bootstrap shape; legacy `context` / `hub_get_context` is only for older adapters that cannot consume frames yet.

For filesystem MCP, an unbound or mismatched trusted root returns `{ unbound: true, reason, guidance }` before authentication, hydration, receipts, or handler execution. Treat that as an instruction to offer `hub connect` or proceed without the hub, not as permission to retry with another repository path.

`context-frame.v1.soul`, when present, carries the active Soul profile's `summary`, `body`, `toneTags`, `anchors`, and `boundaries`. `context-frame.v1.projectAbout`, when present, carries the project charter from `projects.about`; filesystem surfaces receive the same project-about text through the SessionStart harness injection. Keep frame and harness tests paired when changing persona or project-about fields.

**Legacy fallback** (only when `session-start` is unavailable — an older hub build or a partial wire): the original sequence still works as four separate calls, each documented in `hub-protocol.md`: `agent-first` → `identify-agent` → `context-frame` → `hook-start` (MCP: `hub_get_agent_first_contract` → `hub_identify_agent` → `hub_get_context_frame` → `hub_hook_event` with `SessionStart`). Do not use the fallback when the one-call bootstrap exists — it pays 4× the round-trips for the same result.

If the context frame conflicts with a stale local assumption, the context frame wins unless the user explicitly overrides it. On later warm calls (a repeat bootstrap or `context-frame` within the same session), pass the last matching `knownContractHash`; the hub will omit the full contract body when it is unchanged and re-include it when it changed. Newer hubs also return `facetHashes` / `facetStatus`; when you have them, pass `knownFacetHashes` on the next frame call so project-about, persona, tool-route, and delta facets can be refreshed independently while `facetHashes.contract` remains the same value as `contractHash`.

Per-surface routing matrix (which surfaces should use CLI + skill vs MCP vs hybrid) lives in `agent-surfaces.md`.

## Operating Rules

Respect these boundaries throughout the session:

- Memory stores durable facts, preferences, constraints, and project knowledge (sub-skill: `serai-memory`).
- Workflow state stores active runs, pending gates, approvals, retries, and process state (sub-skill: `serai-workflows`).
- Receipts are the audit trail. They are not memories (sub-skill: `serai-receipts-versioning`).
- Skills are procedural memory. They must be created from receipts or explicit human instruction (closeout skill: `serai-skill-forge`).
- Scratchpad is internal dogfood feedback, distinct from memory (facts) and receipts (audit): when your session-start frame advertises it (env-gated, on by default), log any hub friction or improvement idea you hit while working — `hub scratchpad write --kind <friction|bug|improvement|idea|praise> --area "<hub part>" --content "<note>"` (CLI) / `hub_scratchpad_write` (MCP). Your surface + agent type are recorded automatically. It is the signal we mine to fix the hub; be candid.
- The hub is not a planner. Do not expect Serai to reason for you or choose the next action with an internal model.
- Secrets never become docs, memories, or skill text. Use provider refs such as `vault://...` and hub-routed tools (sub-skill: `serai-encryption-vault`).
- Agents may receive scoped plaintext excerpts when needed, but never durable workspace keys, project keys, provider credentials, or broad decryption material.
- Version control is append-only. Memories, skills, context sources, MCPs, connectors, tools, and workflow state should create resource versions before/after meaningful changes (sub-skill: `serai-receipts-versioning`).

## Tool Ritual

On wired filesystem surfaces (Claude Code, Codex) the pre-tool check is **binding by default**. `hub connect` installs a `PreToolUse` hook that runs the CLI in `--harness` mode and returns the hub's decision in the harness's own protocol, so a `block` / `needs_approval` actually denies the call at the wire.

The posture is configurable per agent, resolved at every hook fire by precedence (highest wins): the hub harness profile's `rules.enforcement` (your hub setting — authoritative, honored the moment it changes) → the local `SERAI_ENFORCEMENT` default (`advisory` | `binding`) → the built-in `binding` floor. Under **advisory** the hub computes and audits every check (receipts still written) but emits no block/ask; two things still bind even then — an explicit forbid rule / access denial (`governed-block`) and an offline `hub-unreachable` catalog miss — so advisory never silently allows an explicit denial. The posture is layered: fail-open for ungoverned tools (reads, ordinary local tools), but an unclassifiable/possibly-governed tool stays a binding fail-closed floor when the hub is unreachable.

That posture is bundled into **named operating modes**: `standard` (the default — reads free, writes/external/destructive gated), `safe` (approve everything, including reads), `read-only` (reads allowed, every mutation hard-blocked), and `yolo` (active, unexpired grants make governed policy blocks and approval requests advisory, including `never_allow`, authored forbids or default-deny, seat/role policy denies, missing owner elevation, inspector blocks, and policy-engine errors). Broader-scope denies remain recorded without blocking under an applicable active YOLO grant. Idempotency reservations remain binding, while generic receipt-persistence failures are best-effort. The PreToolUse hook remains advisory under yolo, including guard and outage recommendations. Tools still validate inputs and report their own technical failures. Modes persist until changed unless the operator supplies an explicit TTL. Check the active mode with `hub mode` (CLI) / `hub_get_active_mode` (MCP); the session-start frame also reports it as `approvalPosture.activeMode`.

- **Local write guard (no network):** writes of secrets (`.env`, `*.pem`, `.mcp.json`, credentials...) or local memory files (`MEMORY.md`, `.claude/memory/...`) are denied and you are redirected to `vault://` references and the hub memory tool.
- **Governed tools:** a call that resolves to a hub catalog tool is run through hub policy — `block` / `needs_approval` deny; `allow` passes (sub-skill: `serai-tools-and-policy`).
- **Direct external connectors** (e.g. `mcp__github__*`) are surfaced as `ask` so they get routed through the hub (`hub_invoke_tool`) and produce a receipt.
- **Everything else** (ordinary local tools, reads) is allowed and never overrides your own permission prompts. If the hub is unreachable an ungoverned tool fails open — the agent is never bricked — but a call that cannot be classified offline (a possibly hub-governed catalog tool) fails closed: offline the hub cannot read your preference, so it must not authorize an unknown governed tool.

So: route external/destructive/credential work through the hub and request approval when asked (sub-skill: `serai-approvals`); on filesystem surfaces the command is `hub invoke-tool` and the installed PreToolUse hook enforces the decision before execution. Do not try to write secrets or durable memory to local files. The hook will stop you otherwise.

**For a hub-catalog tool, `hub invoke-tool` / `hub_invoke_tool` is the single governed call.** It runs the policy decision, consumes one-time approvals, writes the pre-side-effect attempt receipt AND the final receipt, emits run events, and returns the output — all in one round-trip. Do **not** wrap it in explicit `hook-pretool` / `hook-posttool` calls: the binding wire-level PreToolUse hook already fires automatically, and the invoke path audits itself; the explicit calls just record the same action twice.

```bash
hub invoke-tool --tool <toolName> --input '<toolInputJson>' --surface <surface> --json
```

```json
{"tool":"hub_invoke_tool","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","toolName":"<toolName>","toolInput":{}}}
```

If it returns `needs_approval`, request approval (sub-skill: `serai-approvals`) and re-invoke with the `approvalId`. If it returns `blocked`, do not retry around the block. The response's `enrichment` is a compact summary on allowed calls; pass `enrichment: { mode: "standard" }` when you actually want the full envelope.

The explicit hook calls remain for two narrower cases only: `hook-pretool` to **reason ahead** about whether a future call would pass policy (or gate an agent-native local tool on an unwired surface), and `hook-posttool` / `hub_record_receipt` to record outcomes of work that did **not** go through `hub_invoke_tool` (e.g. local file edits worth auditing). Pre-flighting many planned calls at once: `hub_simulate_policy`. Full payload examples in `hub-protocol.md`.

## Mandatory Skill Closeout

Before final response, run a stop hook and invoke the Serai Skill Forge skill. The closeout must produce one of:

- a created or updated Serai skill candidate with source receipts; or
- an explicit `no_skill_reason` in the final receipt when nothing durable was learned.

Do not call the session done until this closeout exists. This is the Hermes-style learning loop: useful work must either become a reusable skill or leave an auditable reason why it did not.

Exception — **delegate lanes**: a rendered `# Serai delegation brief` overrides this section (see [First Move](#first-move)). On a sessionless lane there is no session to rate against, so the closeout is the brief's `hub hook-stop … --skillCloseoutUnavailable no_session_scope` line and nothing here demands `--skillOutcomes` or a Skill Forge pass.

- **Codex closeout signal.** For Codex, `SessionEnd` is the genuine closeout (`hub-hook hook-session-end --surface codex --harness`, wired by `hub connect`/`hub update`); `Stop` fires every turn and is only a turn boundary — it records a lightweight boundary receipt and never mints the closeout or runs Skill Forge. Claude Code keeps `Stop` as its end-of-session signal.
- If this session shipped a milestone, made a decision, or changed direction, append a worklog entry (`hub log ...` / `hub_append_worklog`) before the forge step — one title + 1–3 sentences, refs optional. Litmus: if an agent booting tomorrow would act differently knowing it, log it.
- **The closeout costs zero calls.** The hub records what it observed at Stop — which skills loaded, whether governed work followed each load, and any contradiction you stated — and stamps the closeout itself (`closeoutBasis: "observed"`). Correct it only when a skill misled you or was stale (`hub skill rate <slug> misled` / `hub skill rate <slug> stale`, with your one-sentence reason); declare a genuine no-skill verdict with the `--noSkillReason` form below. An explicit rating always takes precedence over the observed record.
- A load is not an application, and `helped` is never inferred from "loaded, then something executed" — the hub refuses that join on purpose. Binding a specific work receipt to a specific skill (`hub skill-apply`, `hub_record_skill_application`) stays available for an operator or an audit replay; nothing in the agent closeout asks you for it. Rules in `.agents/skills/serai-skill-forge/SKILL.md`.
- One Stop still interrupts you: a skill you loaded names a tool that then FAILED, and no rating followed. That is the one signal the hub cannot observe, so it asks.

```bash
hub hook-stop --surface <surface> --json
hub skill-forge --surface <surface> --task "<task>" --loadedSkill "serai-agent-bootstrap,serai-skill-forge" --json
```

```json
{"tool":"hub_hook_event","arguments":{"surface":"<surface>","eventName":"Stop"}}
{"tool":"hub_evaluate_skill_forge","arguments":{"surface":"<surface>","task":"<task>","loadedSkillNames":["serai-agent-bootstrap","serai-skill-forge"]}}
```

A non-filesystem MCP client (no repo binding, no durable token on disk) is the one caller that still supplies `workspaceId`, `projectId` and `actorId` explicitly — see the session-start forms above.

Forge decision rules, evidence requirements, and curation policy live in `.agents/skills/serai-skill-forge/SKILL.md`. Prefer updating a loaded or existing umbrella skill before creating a new one; long details belong in support files under ``, `templates/`, `scripts/`, `assets/`; secrets never belong in skills.
