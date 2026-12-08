---
name: serai-omp-fleet
description: Oh My Pi (omp) delegate lanes instead of codex exec — codex-only provider lock (never OpenRouter), astra-decides/luna-reads model split, the omp -p spawn recipe, in-process subagent fan-out, hub --spawnTemplate interop. Use when delegating to omp, choosing omp vs codex, or picking an omp model tier.
---

# Serai OMP Fleet

## Overview

[`serai-delegation`](../serai-delegation/SKILL.md) defines agent-neutral dialogue; [`serai-codex-fleet`](../serai-codex-fleet/SKILL.md) owns briefs, claims, TTLs, watch cursors, honest completion, and the no-deadlock invariant. This skill only covers how Oh My Pi (`omp`) executes those lanes.

Prefer `codex exec` for battle-proven unattended, audited campaigns. Reach for omp when cheap reader fan-out, a second harness, structured JSON telemetry, or a hard timebox matters. Current measurements and dated evidence live in [model economics](references/model-economics.md), [fleet sizing](references/fleet-sizing.md), and [last verified](references/last-verified.md).

## Operator defaults (locked unless overridden)

- **Provider:** `openai-codex` only. Never OpenRouter or OpenCode Go.
- **Executor:** `openai-codex/gpt-6-astra:high`; follow `DEFAULT_CODEX_FLEET_MODEL` (`packages/core/src/fleet-lanes.ts`) if it moves. Never silently downgrade the model.
- **Recon:** `openai-codex/gpt-5.6-luna:medium`. Luna reads; astra decides.
- Pass effort explicitly: `high` for hard/precision work, `medium` for routine work, `xhigh`/`max` only for an explicitly heavy lane. The machine's `defaultThinkingLevel` may differ.
- Always pass `--config <overlay>` and `--approval-mode yolo`; never disable tools, LSP, or skills.

`<overlay>` is the `codex-only.yml` shipped beside this file: `<skills root>/serai-omp-fleet/` in a flat install, `<router dir>/references/skills/serai-omp-fleet/` in the nested layout, `.agents/skills/serai-omp-fleet/` in a Serai checkout. Resolve it to an absolute path once and reuse it: a conductor lane may run with a lane-scoped HOME, where `~` is not yours.

**The provider lock is not optional.** omp's `retry.modelFallback` defaults to `true`, so with a metered key configured a rate-limited lane can silently re-route mid-run and bill outside the subscription. Use both guards: fully qualified model ids (a bare id can fuzzy-match another provider's same-named model) and the overlay, which sets `disabledProviders: [openrouter, opencode-go]` and `retry.modelFallback: false` for that run only. For important lanes, confirm `message_end.provider` is `openai-codex` in `--mode json` output.

## Spawn recipe

```bash
omp -p \
  --config <overlay> \
  --model openai-codex/gpt-6-astra:high \
  --approval-mode yolo \
  --cwd <lane dir> \
  --max-time 45m \
  --mode json \
  --session-dir <lane dir>/.omp-session \
  "<brief>" > <lane>.out.log 2> <lane>.err.log
```

`-p` is non-interactive; there is no `omp exec`. `--cwd` anchors access, repeatable `--add-dir` expands it, `--max-time` hard-stops the lane, and a lane-specific `--session-dir` prevents collisions. Use `--no-session` for probes and `--profile` when fleets must not share auth, settings, or caches.

Without `--model`, the overlay's `modelRoles.default` (`gpt-6-astra:xhigh`) resolves the lane; pass the model and effort explicitly anyway, and always pass `--model openai-codex/gpt-5.6-luna:medium` for a luna lane.

## Parallelism modes

1. **In-process subagents:** cheapest. One process runs up to `task.maxConcurrency` subagents (overlay: 12, omp default: 32); the overlay routes `scout`/`librarian`/`sonic` to luna and `reviewer`/`security-reviewer`/`designer` to astra. Write the brief to ask for the fan-out (inventory, discovery, first-pass summaries); omp decides whether to spawn.
2. **`omp cleanse`:** paved, file-disjoint diagnostic fixing (`omp cleanse -n 8 -m openai-codex/gpt-6-astra:high -t`). It remains unproven here; dry-run on a scratch branch.
3. **Multi-process lanes:** true fleet. Apply codex-fleet discipline: disjoint claims, spawns staggered 2–5s, a host kept awake (`serai-codex-fleet` → `fleet-patterns.md`), liveness from both logs, and never equate `completed` with `integrated`. Git worktrees are proven; omp copy-on-write `task.isolation` is not.

Prefer in-process fan-out because it pays discovered MCP startup cost once. The codex-fleet lane ceiling does not transfer to omp: size concurrency from [fleet sizing](references/fleet-sizing.md) before a multi-process fleet.

## Hub interop

The conductor accepts a `--spawnTemplate` with `{laneDir}`, `{prompt}`, `{provider}`, `{tier}`, and `{model}` placeholders:

```bash
hub fleet launch --file lanes.json --profile workstation \
  --manifest .serai/cache/fleets/<name>/manifest.json \
  --spawnTemplate 'omp -p --config <overlay> --approval-mode yolo --cwd {laneDir} --model openai-codex/{model}:{tier} --max-time 45m --mode json {prompt}' \
  --json
```

Do not add `caffeinate`; the conductor handles it on macOS. This seam is flag-verified but not live-proven. Before a campaign, run one throwaway lane and verify pidfile/liveness, hub check-ins, completion, auth, and config discovery. A default `codex`-adapter lane's HOME is `<worktree>/.serai/lane-home`, with no `~/.omp`. If check-ins do not land, the conductor stall-quarantines healthy lanes: the kill-cascade documented in `serai-codex-fleet`. Until that probe passes, run omp fleets attended and use the hub for delegation records and receipts rather than spawning.

## Useful omp features

- `--prewalk` / `--plan-yolo`: expensive-plan/cheap-execute; untested here.
- `--from-claude`: import a Claude Code session.
- `--advisor`: passive in-band review for long lanes.
- `--export`, `omp bench --json`, `omp usage`: reports, measurement, and capacity.
- `omp worktree list|clear --json`: inspect and clean omp-managed worktrees at closeout.

Treat unverified features as experiments; the current verification matrix is in [last verified](references/last-verified.md).

## Gotchas

- Use omp's `--max-time`, not platform-specific `timeout(1)`.
- Never run `omp token <provider>` in a lane or transcript; it prints the secret. Use `omp usage`.
- omp auto-discovers repo/user skills and MCP configuration. Pin `--skills <globs>` for hermetic work.
- omp streams JSON to stdout; modern codex streams to stderr, so copied liveness checks read the wrong log.
- Never mutate `~/.omp/agent/config.yml` for a fleet; use the per-run overlay.
- Audit MCP child-process arguments separately; discovered servers may expose credentials through process listings.

## Boundaries

- Fleet doctrine and conductor gotchas → [`serai-codex-fleet`](../serai-codex-fleet/SKILL.md).
- Dialogue semantics → [`serai-delegation`](../serai-delegation/SKILL.md).
- Risky/external tool calls → `hub invoke-tool` plus [`serai-approvals`](../serai-approvals/SKILL.md). An omp lane on `--approval-mode yolo` has bypassed *omp's* prompt, not hub policy.
- OMP pricing evidence → [model economics](references/model-economics.md).
- Memory and concurrency evidence → [fleet sizing](references/fleet-sizing.md).
- Version-specific claims → [last verified](references/last-verified.md).
