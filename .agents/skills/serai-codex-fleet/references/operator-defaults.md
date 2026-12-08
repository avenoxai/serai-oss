# Operator defaults, invariants, and the reasoning behind each locked value

The long form of `SKILL.md` -> `## Contract`. Open it for the *why* behind a locked value, the model history, the style-contract switch, the role-preset adapter strings, or the full wording of a usage invariant. The compact table in `SKILL.md` carries the same values; this file carries the argument for them.

## Overview

[`serai-delegation`](../../serai-delegation/SKILL.md) defines the agent-neutral dialogue protocol (ask/answer, guidance, notes, watch). This skill is the **orchestrator-side runbook for Codex specifically**: how to spawn the delegate processes, which model and reasoning tier to use, and how to run many lanes without melting the operator. Delegates do NOT need this skill — the brief the hub renders is their entire contract. The router resolves its installed location in either layout.

## Operator defaults (locked unless the operator overrides per task)

| Setting | Default | Why |
|---|---|---|
| Model | `gpt-6-astra` (`-m gpt-6-astra`) | The fleet workhorse since 2026-09-05; replaced `gpt-5.6-sol`. Never silently downgrade. |
| Reasoning | `high` for hard/precision lanes, `medium` for routine lanes (`-c model_reasoning_effort="high"`) | Decided 2026-09-07: astra is a frontier-tier model, so medium/high is enough for most lanes; `xhigh`/`max` are reserved for an explicitly heavy lane or the deep/gate presets. This supersedes the earlier xhigh-by-default rule on gpt-5.6-sol. Supported efforts are `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`. Deep/gate presets use `max`; reserve `ultra` for an explicit lane that intentionally permits OpenAI's automatic task delegation. |
| Service tier | **standard — do NOT pass `service_tier="fast"`** | Quality and rate-limit headroom over latency. Delegated lanes run in the background; nobody is staring at them. Fast tier only on explicit operator request. |
| User config | `--ignore-user-config --enable hooks` | Do not load inherited `$CODEX_HOME/config.toml` entries (especially credentialed MCP servers). Authentication and `hooks.json` still use `CODEX_HOME`; `--enable hooks` restores the required feature explicitly. |
| Sandbox | `--dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check` | The delegate must reach the hub (network) and write its lane. `--dangerously-bypass-hook-trust` is required because a headless lane can't perform the interactive `/hooks` trust gesture, so without it the enabled Serai lifecycle hooks stay INERT and never fire; it only runs hooks that are already ENABLED. Risky/external tools still route through `hub invoke-tool` + approvals — neither bypass bypasses hub policy. |
| Working dir | `-C <lane dir>` | Anchor each lane in its claimed directory. |

**Model history:** gpt-5.5 → gpt-5.6-sol (2026-07) → **gpt-6-astra (2026-09-05)**. `gpt-6-astra` supports `low`/`medium`/`high`/`xhigh`/`max`/`ultra` and its cache default is `medium`, so always pass the effort explicitly. Older measurements in this file that name gpt-5.6-sol are historical evidence, not the current default.

**GPT-6 family (Codex model cache, 2026-09-24):** `gpt-6-astra` (frontier; efforts `low`…`ultra`), `gpt-6-sol` (workhorse; `low`…`ultra`), `gpt-6-luna` (fast/cheap; `low`…`max`, no `ultra`); every `gpt-5.6-*` model is listed as Older. The fleet uses only `DEFAULT_CODEX_FLEET_MODEL` — the quick tier is a lower effort, not sol or luna. OpenAI's own starting efforts (Sol medium, Luna high, Astra low) are a general starting point; the lane presets in `packages/core/src/fleet-lanes.ts` (executor high, qa medium, explorer/librarian low, deep/gate max) are what the conductor resolves, so the code wins where they differ.

**astra is a peer, not a small model (2026-09-07):** it is a frontier-tier model and better than many orchestrators in some areas. Orchestrators should spawn a short astra lane for second opinions on hard design or correctness calls and weigh the answer as peer review. Briefs may assume frontier-level comprehension; spec discipline is about scope and contract, not about simplifying the problem.

**Style contracts (shipped 2026-07-22, style-lab-w0 evidence):** every fleet lane prompt can carry a `## Style contract` section — a ~7-line `terse-v1` output-register block (terse prose, technical payload byte-exact, uncertainty stated explicitly). Default is `auto`: ON for read-only report-class roles (explorer/librarian/qa/planner/reviewers), OFF for executor/safety lanes. Override per lane with `styleContract: "terse-v1"|"off"|"auto"` in lanes.json, or per fleet with `--styleContract auto|on|off` on `fleet plan/launch`. Measured on 10 paired report lanes (gpt-5.6-sol/medium): median −12.9% output tokens, −33.5% total tokens, −22.7% wall-clock, zero anchor/quality loss (`fleets/style-lab-w0/w0-final.md`). Do NOT stack a second style instruction in briefs on top of it.


### Usage and lifecycle invariants

- **Every unattended/background Codex run MUST have a fleet manifest and conductor.** Do not launch fleets with hand-written `nohup ... &`, `disown`, detached shell loops, or `ps | grep` pollers. Those shapes have no trustworthy task-to-PID ownership and can leave a terminal task's `codex exec` alive indefinitely.
- **Role presets are the usage budget.** Keep `explorer`/`librarian` on low, `qa` on medium, `executor` on high (decided 2026-09-07; the code preset in `packages/core/src/fleet-lanes.ts` resolves `executor` to `high` since 2026-09-12), and deep/gate roles on max. A further upward `providerAdapter`/`--reasoning` override (to max/ultra) requires an operator-approved reason in the fleet brief; never raise every lane "just in case."
- **Task completion is the final lane mutation.** Prepare the final report, run `hook-stop` + Skill Forge, flush required receipts, then call `task-complete` last — claim first with `hub task-claim --taskId <id> --surface <surface> --json` and read the token from `.value.task.claimToken` (the exact path; the envelope nests it under `value.task`). Once every task is terminal, the conductor terminates any residual lane process group (TERM, then KILL if needed) before releasing its pidfile.
- **Verify zero residue at closeout.** Run `hub fleet status --manifest <path> --json` and `hub fleet doctor --manifest <path> --json`; a terminal task with a live PID is an orphan, not useful capacity. Codex Desktop app-server/MCP helpers and Serai sync daemons are diagnostics, not model lanes.
- **Keep exploratory fleets small.** Start with one lane per distinct question and a declared timebox. Expand only after the first wave proves the brief and adapter are economical. A six-lane QA study at high reasoning is six independent limit consumers even when prompt caching works.
