---
name: serai-delegation
description: Hub-mediated orchestrator/delegate dialogue (ADR delegation-bridge.v1) — ask/answer with TTL defaults, acknowledged guidance, progress notes, blocking watch, lane claims, the delegation brief. Use when delegating to another agent, working AS a delegate on a hub task, or when a delegate is blocked on a decision.
---

# Serai Delegation Bridge

## Overview

The bridge turns a fire-and-forget delegation into a live, audited dialogue. The hub (not a socket, not a shared file) carries four message motions, all scoped to a delegation's workflow task + run:

- **Question** (delegate → orchestrator/human): blocked-on-a-decision, with answer options, a **proposed default**, and a **TTL** — on expiry the asker proceeds with its own default instead of stalling.
- **Answer** (orchestrator/human → delegate): resolves the question. Separation of duties applies — the user owning the asking actor cannot answer it without an explicit `ownerOverride` (recorded on the resolution receipt). Requires write privilege (editor+).
- **Guidance** (orchestrator → delegate): unsolicited mid-flight advice ("prefer X", "skip Y"). The assigned delegate acknowledges it at its next checkpoint; guidance is binding from that point.
- **Progress note** (delegate → timeline): milestone breadcrumbs. Run events only — no rows, no receipts; they ride the watch payload but never wake the watcher.

Everything lands on the run timeline (`DelegationQuestionAsked/Answered`, `DelegationGuidanceIssued/Acknowledged`, `DelegationProgressNoted`) and the project war room, and questions are answerable from the web inbox (Agents dashboard → Delegate Questions).

**Lane claims** (`--laneClaims` on `hub delegate`) are path globs recorded on the task so parallel agents can see each other's working set. Generic delegations still treat them as an audited claim; fleet write lanes (`--laneRole executor`, etc.) require claims and batch fan-outs reject overlapping write claims unless the orchestrator marks the overlap intentional.

## When to use

- You are about to delegate work to another agent and want mid-flight interaction (questions back, advice forward) instead of a blind handoff.
- You ARE the delegate on a hub task and hit a decision you cannot make alone.
- You are orchestrating parallel delegates and need to block until one needs attention.
- A human should answer from the hub UI instead of the terminal.

## Orchestrator protocol (the agent that delegates)

1. **Delegate with lanes**: `hub delegate --content "<instructions>" --assignedActor <actorId> --assignedSurface codex --laneClaims "src/queue/**,test/queue/**" --json` → note `task.id`.
2. **Render the brief**: `hub task brief <taskId> --json` (or without `--json` for raw markdown). The brief is the protocol contract you paste into the delegate's prompt — task, lane claim, and the exact `hub task ...` commands with the right scope flags. Alongside it, embed the relevant **hub skill pointers** (from your prewarm hints or `hub skill-get <slug>`) and the **closeout requirement** — a delegate only uses what its prompt carries, and skills it never hears about might as well not exist.
3. **Spawn the delegate** (e.g. `codex exec "<brief>"`) as a background process.
4. **Watch**: `hub task watch --json` (all your delegated tasks, time cursor) or `hub task watch --runId <runId> --json` (one run, sequence cursor). Add `--checkinTimeoutMinutes <m>` to catch delegates that die before their first hub call (and optionally `--silenceTimeoutMinutes <m>` — generous, long reasoning turns are legitimately quiet). The command **blocks** and exits when attention is needed:
   - `reason: "question"` → answer it: `hub task answer --messageId <id> --surface <surface> --answer "..." --json` (add `--ownerOverride` if you own the asking agent too — the solo-operator reality; it is recorded on the receipt).
   - `reason: "completion"` → a watched task settled; read `completions[].status` and collect results via `hub task-status --taskId <id> --json`.
   - `reason: "stalled"` → a delegate looks dead (`stalledTasks[]`: `never-checked-in` = no hub contact within the window; `silent` = checked in, then went quiet). The hub task is still live — kill the delegate's surface process and respawn it with the same brief. Each stall episode wakes the watch exactly once; the payload keeps listing current stalls either way.
   - `reason: "timeout" | "interrupt"` → no attention; relaunch or stop.
5. **Relaunch with the returned cursor** (`--sinceSequence <n>` / `--sinceTime <iso>`) so consumed completions/progress do not re-wake you. Pending questions always wake a fresh watch — they are unresolved attention regardless of age.
6. **Advise any time**: `hub task advise --taskId <id> --surface <surface> --guidance "..." --json`. Check acknowledgment via `hub task messages --taskId <id> --messageKind guidance --status acknowledged --json`.

Run `watch` with `--pollSeconds` only in tests; the default cadence (5s for the first minute, then 15s + jitter) is tuned for real runs. Add `--ttlMinutes` to bound a watch.

## Delegate protocol (the agent working a hub task)

The brief you were handed contains exact commands with the right `--workspace/--project/--surface` flags. The contract:

0. **Check in first**, before any other work: `hub task note --taskId <id> --surface <surface> --note "checked in" --json`. The orchestrator's watch treats a delegate with no hub contact as dead and may respawn it — your first note is the liveness signal. Keep the explicit surface on every mutable task command because agent credentials are surface-keyed.
1. **Blocked on a decision?** Ask with a default and a TTL, and block on the answer:
   `hub task ask --taskId <id> --surface <surface> --question "..." --options "a,b" --defaultAnswer "a" --ttlMinutes 30 --wait --json`
   - `resolution: "answered"` → follow `message.answer`.
   - `resolution: "expired-with-default"` (or `"expired-unanswerable"` when you proposed no default) → proceed with your default. **Never block forever** — the TTL is the contract. The old CLI-only spelling still ships one release as the deprecated alias field `resolutionLegacy: "timed_out_default"`; read `resolution`.
   - Bundle questions; each one context-switches the orchestrator. Always propose a default so the answer can be one word.
2. **At each milestone**: `hub task note --taskId <id> --surface <surface> --note "..." --json`.
3. **Before each major phase**, pull and acknowledge guidance:
   `hub task messages --taskId <id> --surface <surface> --messageKind guidance --json`, then `hub task ack --messageId <id> --surface <surface> --note "..." --json` for each. Guidance is binding at the next checkpoint.
4. **Done**: claim first with `hub task-claim --taskId <id> --surface <surface> --json`, read the returned token from `.value.task.claimToken`, then pass it to `hub task-complete --taskId <id> --surface <surface> --claimToken <claimToken> --runStatus succeeded --input '{"summary":"...","touchedFiles":["path/to/file.ts"],"diagnostics":[{"status":"passed","command":"pnpm test","scope":"path/to/file.ts","evidenceRef":"path/to/test.ts"}]}' --json` (or `--runStatus failed` with `--reason` — report honestly). Every passed diagnostic scope must path-cover the touched files it verifies. Closeout counts as part of done: if the brief pointed you at skills and you loaded them, rate them (`--skillOutcomes` at hook-stop) and record a Skill Forge action or `--noSkillReason` — unrated loads teach the hub nothing.

**Canonical claim-token path.** The claim returns the FULL point envelope by default, so the token lives at `.value.task.claimToken` (and the lease at `.value.task.claimLeaseExpiresAt`). For a small envelope add `--compact` — or `--fields claimToken,lease,status`: `hub task-claim --taskId <id> --surface <surface> --compact --json` lifts the same identity to the top of `.value` (`.value.claimToken`, `.value.claimLeaseExpiresAt`, `.value.status`) and drops the task description and receipt. The same two flags work on `hub task-status --taskId <id> --surface <surface> --compact --json` and on `hub task claims-widen --taskId <id> --surface <surface> --add <path> --compact --json`. Compact is opt-in: existing readers of `.value.task` keep working untouched.

On MCP surfaces (Claude/ChatGPT Desktop) the non-blocking halves are tools: `hub_ask_delegation_question` + `hub_check_delegation_answer` (poll between turns), `hub_answer_delegation_question`, `hub_advise_delegation`, `hub_acknowledge_delegation_guidance`, `hub_note_delegation_progress`, `hub_list_delegation_messages`, `hub_build_delegation_brief`. Blocking `--wait`/`watch` exist only on the CLI.

## Rules and edges

- **A question is taxed**: body ≤ 8KB, ≤ 20 options × 1KB, default ≤ 1KB, answer ≤ 8KB, note ≤ 2KB. Oversize throws — shorten, never truncate.
- **First resolution wins**: a double answer throws `already answered`; an answer after the TTL throws `already expired` (the asker has already proceeded). If a real answer lands before the asker's expiry write, the asker gets the better answer (`alreadyResolved: true`).
- **Expire-with-default is not an answer**: only the asker may take its own default, only after the TTL, and it bypasses separation of duties (resolving to your own stated default is the contract).
- **Authority**: orchestrator guidance outranks the delegate's preference. Escalation beyond the dialogue (risky/external tools) still routes through `hub invoke-tool` and approvals ([`serai-approvals`](../serai-approvals/SKILL.md)) — the dialogue never bypasses policy.
- **Dialogue attaches to live work only**: asking/advising on a settled task or finished run throws. Answer/ack on a finished run still resolves the row (audit) but skips the timeline append.

## Boundaries

- Delegation lifecycle (create/complete/cancel/batch/join, schedules) → [`serai-workflows`](../serai-workflows/SKILL.md). This skill is the *dialogue* layered on top.
- Human sign-off gates for risky tools → [`serai-approvals`](../serai-approvals/SKILL.md). An answer unblocks work; an approval authorizes risk.
- Durable facts/preferences that outlive the run → [`serai-memory`](../serai-memory/SKILL.md), not progress notes.
- Cross-surface session transfer (context + receipts package) → [`serai-handoffs`](../serai-handoffs/SKILL.md). The bridge keeps one delegation alive; a handoff moves the whole session.
