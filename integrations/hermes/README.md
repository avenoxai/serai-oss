# serai-hermes

`serai-hermes` is the native Hermes runtime adapter for Serai governance. It is a Python 3.11+
plugin with no third-party runtime dependencies. The hub remains the policy, approval, receipt,
memory, and workflow authority; the plugin only translates Hermes lifecycle/tool hooks to the
commands in Hermes' Serai contract.

## Installation

Copy `integrations/hermes/serai-hermes/` as a directory to
`$HERMES_HOME/plugins/serai-hermes/` (or `~/.hermes/plugins/serai-hermes/` when `HERMES_HOME` is
unset), then add `serai-hermes` to `plugins.enabled` in Hermes `config.yaml`. `hub connect` owns
that managed installation and enablement flow; manual copying is useful only for development.

`hub connect --surfaces hermes` resolves the same home the plugin does, with this precedence:
an explicit `--homeDir` (Serai then uses `<homeDir>/.hermes`), else `HERMES_HOME`, else
`~/.hermes`. `HERMES_HOME` must be an absolute path without `..` segments; `hub connect` refuses
anything else instead of writing to a different directory. `hub update`, `hub doctor` and
`hub disconnect` resolve the same home, so run them with the same `HERMES_HOME` as Hermes itself.
The machine-global note is written to `SOUL.md` in that home.

The plugin reads only `$HERMES_HOME/serai.json`. A missing or malformed file, a missing/invalid
`enforcement`, or `enforcement: disabled` leaves the plugin dormant. Dormancy and runtime
degradation are recorded in `$HERMES_HOME/serai-plugin.log` without exposing environment values.

## Runtime mapping

| Contract command | Hermes hook | Behavior |
| --- | --- | --- |
| `sessionStart` | `on_session_start` | Bootstraps the session, caches returned context, starts the daemon heartbeat. |
| `userPromptSubmit` | `pre_llm_call` | Sends prompt telemetry and injects returned/cached context into the current user turn. |
| `preToolUse` | `pre_tool_call` | Maps allow, deny, and approval checkpoints to Hermes' native decision vocabulary. |
| `postToolUse` | `post_tool_call` | Sends a bounded receipt payload on a daemon worker; includes `skill_view`/`skill_manage` telemetry. |
| `stop` | `on_session_finalize` | Stops that session's heartbeat and runs closeout. |
| `heartbeat` | plugin daemon thread | Runs at `heartbeat.intervalSeconds`; all failures are absorbed and logged. |

Hermes' installed plugin API has no `transform_user_message` hook, and return values from
`on_session_start` are ignored. The supported `pre_llm_call` hook is therefore used for both
right-time prompt telemetry and ephemeral context injection. This mechanism is supported by the
CLI and gateway because it is consumed by the shared conversation loop; the plugin does not use
the CLI-only `ctx.inject_message` fallback.

Hermes has no pre/post-compaction plugin hooks. The `preCompact` and `postCompact` commands in
`serai.json` remain intentionally dormant. `on_session_end` is per turn and is never used for
Serai closeout.

## Decisions and failure posture

Commands are split with `shlex` and run without a shell. Each receives one bounded JSON object on
stdin, inherits the session working directory as `cwd`, and has captured stdout/stderr. The
default pre-tool timeout is 15 seconds in binding mode and 5 seconds in advisory mode; other hooks
default to 10 seconds and heartbeat to 30 seconds. Positive numeric overrides can be supplied in
the optional `timeouts` object using the contract keys.

- Binding: deny becomes a native `block`; an approval checkpoint becomes native `approve`; any
  timeout, launch error, or malformed output becomes `serai-hub-unreachable`.
- Advisory: deny, approval, and internal-failure outcomes are recorded but never block Hermes.
- YOLO: a binding approval checkpoint becomes `approval-unavailable-yolo`, because Hermes bypasses
  its approval gate in YOLO. Advisory remains record-only. Explicit blocks still survive YOLO.

The plugin parses the Hermes envelope emitted by Serai's harness renderer:
`hookSpecificOutput.permissionDecision`, `permissionDecisionReason`, `requiredAction`, `category`,
and optional `recovery`. Exit code 2 is always treated as a deny. The local JSONL diagnostic file
rotates once at 1 MB to `serai-plugin.log.1`.

## Unsupported Hermes modes

- Governed automation should use `hermes chat -q -Q`; `hermes -z` forces YOLO and omits
  `on_session_finalize`.
- Hermes cron workers do not currently emit `on_session_finalize`.
- Direct `hermes send` bypasses the model tool loop and therefore the plugin's pre-tool gate.
- Compaction lifecycle receipts are unavailable because Hermes exposes no matching seam.

Run the isolated suite from the repository root:

```sh
python3 -m pytest integrations/hermes -q
```
