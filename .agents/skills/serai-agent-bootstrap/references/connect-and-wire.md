# Connect & Self-Wire

Before the session contract in `SKILL.md` can work, the harness must be present: this router skill installed, session/tool hooks merged, the `serai` MCP server registered, and the approval policy set. Do not assume it is. Check, repair if needed, then ask the user to restart.

This is the one-command flow. The agent drives it; the agent does not hand-edit `settings.json`, `config.toml`, or MCP registration files. `hub connect` owns first enrollment; `hub update` owns normal drift repair. The hub still enforces receipts/approvals server-side — wiring is convenience and UX, not the security boundary.

## Check

Run `hub doctor`. It reports each surface's checks, `allWired`, and `restartRequired`.

```bash
hub doctor --json
```

## Repair

If the current git repository has no `.serai/config.json`, run `connect` from its root. It reuses the durable workspace/actor identity, preserves a valid project chosen by `hub init`, otherwise matches or creates the repository project, and writes the local binding before requesting context. It also installs the router skill plus all 17 domain sub-skills, merges hooks, registers filesystem MCP with trusted surface metadata (repository authority comes from each server launch root), and sets the hub-mediated approval policy. Repo-local memory files receive the connected block; user-global Claude/Hermes files receive only a conditional, project-neutral installation notice.

```bash
hub connect --json
# or scope it:
hub connect --surfaces claude-code --json
```

`hub connect` requires a git authority boundary; run `git init` first for a new codebase. The success output names the exact workspace and project. Reusing one durable actor across repositories is expected—each repository still gets its own project binding. Use `hub connect --never` to keep a repository permanently silent.

If a connected surface is stale or partially drifted, run `update` instead:

```bash
hub update --json
# or scope it:
hub update --surfaces claude-code --json
```

`hub update` refreshes hub-owned skills, hooks, MCP registrations, and conditional global memory blocks with backups. In an unbound repository it may repair global wiring, but it cannot activate, hydrate, or attribute work to any project. SessionStart auto-update stays conservative: it can restore already-owned stale artifacts, but it will not rewrite Claude Code's hot `.claude.json` MCP entry or create a connected memory block for an arbitrary cwd.

## Restart

If `connect`, `update`, or `doctor` reports `restartRequired: true`, tell the user the exact `restartHint` for their surface and stop here. Hooks, MCP servers, and skills only load when the client starts; you cannot load them mid-session. Example: `"Serai is wired. Quit Claude Code fully and reopen, then I'll continue."`

## Verify

After restart, `hub doctor` should report `allWired: true`. Then proceed to the session contract in the router `SKILL.md`.

## Desktop and MCP-only surfaces

Desktop/MCP clients (ChatGPT Desktop, Claude Desktop) register the Serai MCP server in the app, not on disk — for those, skip the filesystem repair and just call `hub_get_agent_first_contract` at session start. The self-wire flow above is for filesystem surfaces: Codex, Claude Code, and Hermes. Cursor has a documented memory target for future support, but the onboarding command still blocks it; do not run `hub connect --surfaces cursor` until `onboardSurfaces` includes Cursor.

## What `hub connect` writes

On filesystem surfaces, `hub connect` is idempotent and writes only the selected repository scope plus missing/drifted wiring:

- `.serai/config.json`, the sole ambient project authority, with the exact selected workspace/project;
- the router skill `serai-agent-bootstrap/SKILL.md` and all 17 domain sub-skill `SKILL.md` files under `.agents/skills/`;
- surface hook config wired to the CLI in `--harness` mode; hook events resolve scope from their payload cwd;
- filesystem MCP registration stamped with trusted surface metadata; the server derives repository authority from `SERAI_REPO_ROOT` when explicitly configured, otherwise its nearest git root/cwd;
- the sentinel-delimited connected block in repo-local memory files and a conditional, project-neutral notice in user-global memory files.

Plain `hub disconnect` removes the repo-local binding and connected memory block while retaining the durable actor identity for cheap reconnect. `hub disconnect --purge` additionally revokes/removes identity and global hook/MCP wiring.
