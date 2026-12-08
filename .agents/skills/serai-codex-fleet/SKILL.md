---
name: serai-codex-fleet
description: Spawning and steering Codex delegate lanes — the `codex exec` recipe, locked model/reasoning/sandbox defaults, conductor launch/attend/halt, lane claims, watch and answer. Load when delegating work to Codex, one lane or fifty. Not the dialogue protocol (`serai-delegation`), not omp lanes (`serai-omp-fleet`).
---

# Serai Codex Fleet

_Verified against: 2026-09-24. Values that rot here: model, effort, spawn flags. Authority: `packages/core/src/fleet-lanes.ts:28`, `references/operator-defaults.md`._

## Not this skill

- Ask/answer/guidance/watch, TTLs, SoD → `serai-delegation`: the conversation, not the process.
- Lanes on Oh My Pi rather than `codex exec` → `serai-omp-fleet`.
- Creating/completing/cancelling the hub task → `serai-workflows`: a hub row, not an OS process.
- Delegates never load this skill; their brief is the whole contract.

## Quickstart

```bash
hub fleet plan --file lanes.json --profile workstation --manifest <path> --json
hub fleet launch --file lanes.json --manifest <path> --provision --json
hub fleet run --manifest <path> --policy policy.json --json
hub fleet attend --manifest <path> --ttlMinutes 60 --json
hub fleet status --manifest <path> --json
hub fleet halt --manifest <path> --reason "<why>"
```

`--spawn` on `launch` is for one attended lane; the conductor spawns everything else, and `resume` recovers a crash.

Spawn template (what the conductor renders per lane; override with `--spawnTemplate`):

```
codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check -C {laneDir} -m {model} -c model_reasoning_effort="{tier}" -c mcp_servers={} {prompt}
```

## Contract

| Setting | Default |
|---|---|
| Model | `gpt-6-astra` (`-m gpt-6-astra`) |
| Reasoning | `high` for hard/precision lanes, `medium` for routine lanes; xhigh/max only for an explicitly heavy lane |
| Service tier | **standard — do NOT pass `service_tier="fast"`** |
| User config | `--ignore-user-config --enable hooks` |
| Sandbox | `--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check` |
| Working dir | `-C <lane dir>` |

- Unattended, background or multi-lane runs get a manifest and a conductor — never `nohup` or a detached poller.
- Role presets are the budget: explorer/librarian low, qa medium, executor high, deep/gate max.
- astra is a frontier-tier peer: consult it for second opinions on hard calls; never brief it as a small model.
- `task-complete` is the LAST lane mutation: report, `hook-stop` + Skill Forge, receipts, then claim and complete.
- Verify zero residue at closeout (`fleet status`/`fleet doctor`): a terminal task with a live pid is an orphan.
- Keep exploratory fleets small: one lane per question, a declared timebox, expand after wave one.
- Before working in any foreign worktree, check `LANE-CLAIM`; write it at claim time with owner session, item, timestamp.
- Join only on verifier evidence: `requireFleetVerification: true`, an approve citing executor evidence, `verificationStatus` passed.
- No deps? See [read-only runtime](references/read-only-runtime.md).

Prefer role presets over raw adapter strings. The hub records the resolved adapter and completion contract for audit. The code default (`DEFAULT_CODEX_FLEET_MODEL`, `packages/core/src/fleet-lanes.ts`) is `gpt-6-astra`, so every preset resolves to the operator default with no manual override: `executor` -> `codex/gpt-6-astra/high`, planner/metis/momus/code-reviewer/gate-reviewer (every deep and gate role, no carve-outs) -> `codex/gpt-6-astra/max`, `qa` -> `codex/gpt-6-astra/medium`, `explorer`/`librarian` -> `codex/gpt-6-astra/low`. The quick tier is a cheaper EFFORT, not a cheaper model: one model id for the whole fleet. `ultra` remains opt-in because its automatic delegation can create nested work outside the intended Serai lane topology.

## Boundaries

- Dialogue protocol semantics (SoD, TTL races, caps, watch cursors) → [`serai-delegation`](../serai-delegation/SKILL.md).
- Delegation lifecycle and schedules → [`serai-workflows`](../serai-workflows/SKILL.md).
- Risky/external tool calls from any lane → `hub invoke-tool` + [`serai-approvals`](../serai-approvals/SKILL.md); spawning with a bypassed OS sandbox never bypasses hub policy.

## References

Open under `references/`:

- `operator-defaults.md` — the why behind a locked value.
- `conductor-and-program.md` — before launching anything unattended.
- `remote-hosts.md` — running the conductor on another host.
- `fleet-patterns.md` — more than one lane, a lane misbehaving, or a symptom nothing else here names.
- `carve-and-fix-fleets.md` — many lanes on one file or one tree.
- `read-only-runtime.md` — baseline tests and lane-change prerequisites.
