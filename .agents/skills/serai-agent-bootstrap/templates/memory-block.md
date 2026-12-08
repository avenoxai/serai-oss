<!-- serai:start -->
## Serai

This project is connected to **Serai** — an agent-neutral control plane (receipts, approvals, scoped memory, tool routing, version history). The hub owns policy and audit; the agent (you) owns reasoning.

**Before meaningful work, load the installed `serai-agent-bootstrap` router skill for your current client** — `hub connect` installs it into your home (`~/.claude/skills/`, `~/.agents/skills/`, `~/.hermes/skills/`, `~/.flowly/skills/`), not into this repository, so use your client's skill discovery and do not assume this project contains Serai's source checkout. It defines the session contract, lists the {{SUB_SKILL_COUNT}} domain sub-skills, and tells you when to load each one.

**Contract (read once, follow always):**
1. Bootstrap exactly once: if the host-injected `Serai scope:` line says `bootstrap=complete`, reuse it and do not call SessionStart again; otherwise call `hub session-start` (CLI) / `hub_session_start` (MCP) once.
2. Route external/credentialed/destructive tools through the hub: `hub_invoke_tool` is the single governed call (policy, approvals, attempt + final receipts, output). The `PreToolUse` hook applies the configured posture — binding blocks/asks (`block` / `needs_approval`), advisory records-only (e.g. under `yolo` mode); `hub mode` shows the active style. Don't double-audit invokes with explicit pre/post hook calls.
3. When Coach surfaces a capability card, teach inside the work: do-then-narrate if safe, else one concise offer; dismiss after two declines/ignores.
4. Close every session with `hook-stop` + Skill Forge (`.agents/skills/serai-skill-forge/`): the hub records the closeout it observed, so you owe no ratings call — correct it only when a skill misled you or was stale (`hub skill rate <slug> misled|stale`), or record `no_skill_reason` when nothing durable was learned.

On filesystem surfaces, Serai is active only when the current repository contains its own `.serai/config.json`. Durable tokens identify the actor and workspace; they never supply project scope. Without that local binding, offer `hub connect` once or proceed without Serai—never load context from another project.

Demo fixture ids are only for `SERAI_RUNTIME_MODE=demo`; real filesystem sessions use the repo-local `.serai/config.json`. Explicit hub-provided scope is reserved for authenticated non-filesystem clients.

**Common commands (real bound repo):**
```bash
hub session-start --surface <surface> --json
```
The repo-local `.serai/config.json` is the authority for workspace and project, and the durable agent token resolves the actor — so no scope flags, and no shell preamble to get them wrong.

If `hub` is not on PATH, call the launcher `hub connect` installed for you by absolute path (`~/.local/bin/hub`) and stay in this project. Never `cd` into Serai's own checkout to bootstrap a different project — the repository you are standing in is what supplies the scope.

Config: `.serai/config.json` (committed). Token: `~/.serai/agent.<surface>.json`, one per surface (legacy single-surface installs may still carry `agent.json`); never committed. Remove this block with `hub disconnect`.
<!-- serai:end -->
