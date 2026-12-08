# Remote fleet hosts

Open when the conductor should run on a registered execution host instead of this box: the sync/remote/collect path, host-registry defaults, fresh-host identity, and the failure modes that only appear remotely.

## Remote execution hosts (fleet-remote v0)

Fleet-remote v0 moves the complete conductor boundary to one registered host; it does not split one conductor across hosts. Use the paved path:

```bash
hub fleet hosts --check --json
hub fleet sync --host <host> --require <pushed-sha> --json
hub fleet remote --host <host> -- <launch|run|attend|status|doctor|halt|resume> <remote-args>
hub fleet collect --host <host> --manifest .serai/cache/fleets/<group>/manifest.json --json
```

The conductor, manifest, journal, logs, and lane worktrees live on the execution host. The delegation bridge remains hub-mediated and host-agnostic. Push `main` before sync and keep `--require <sha>` as the launch fence; collection publishes server-side `fleet/<group>/<lane>` branches and fetches them through a local SSH git remote named for the host for deliberate integration.

Relative remote manifest paths passed to `fleet collect` resolve against the host `repoPath`; absolute paths remain unchanged. `fleet hosts --check` includes `codexAuthMtime` as an ISO-8601 timestamp, or `null` when Codex's `auth.json` cannot be read.

Fresh-host identity has a known chicken-and-egg gap: agent-first and hub update/enrollment both require an existing token, and bundle authentication ignores `SERAI_AGENT_TOKEN`. Until durable enrollment is fixed, use `scripts/fleet-host-mint-token.mjs` with the host-provided `SERAI_HUB_TOKEN_SECRET` to mint the owner/actor-bound, six-hour `SERAI_HUB_TOKEN`; never echo or log it. Host renewal timers and the Codex CLI pin are documented in `docs/FLEET_REMOTE.md`.

Bench-candidate approval and tuning activation are a different scope from the fleet host. Follow the exact throwaway-Git-root recipe in repo-root `docs/FLEET_REMOTE.md` (section `Bench-scope variant: cross-scope candidate operations`); a token or explicit scope flags without that repo binding still fails `repo_unbound`, and no `approve-candidate` verb exists. Ranking-change fleets must also apply the binding conflict-family canary pinned in the repo-root `docs/architecture/context-v5-frame-relevance-spec.md` and repo-root `docs/architecture/hub-bench-l2-battery-v10-readout.md` (both under `Binding evaluation rule: conflict-family canary`).

Live-proven remote-host gotchas (2026-07-16):

- **Registry `profile` is a remote execution default.** Remote `plan`, `launch`, and `run` auto-forward it when their arguments omit `--profile`; an explicit profile wins.
- **Registry `maxLanes` is enforced at remote launch.** When a readable `--file` contains more lanes than the host limit, launch stops with `max_lanes_exceeded`; split the fleet or raise the registry limit deliberately.
- **Post-completion stall quarantine can be an artifact.** Check `conductor.journal.jsonl` and the lane `.out.log` for a landed completion before believing quarantine. A refused respawn after the worktree HEAD moved is the anti-double-drive guard working, not another failure.
- **Wrapper kills can orphan a finished lane.** The lane's `.out.log` plus hub receipts remain the record. The orchestrator recovers the durable completion by claiming the task and calling `task-complete` with the verified result rather than rerunning the finished brief.
- **A foreign core export can stale the dist used by tsx-run hub calls.** If the shim fails after such a change, rebuild `@serai/core` before retrying the hub verb.
