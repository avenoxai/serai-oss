# Spawn, conductor, and program operation

The full launch path behind `SKILL.md` -> `## Quickstart`: the numbered one-lane spawn recipe, the conductor loop that is mandatory for unattended or multi-lane runs, its policy shape and failure modes, and the rules for authoring a fleet program. Open it before launching anything you will not sit and watch.

## Spawn recipe (one lane)

Prefer the paved CLI path over hand-written launch scripts:

1. **Plan first**:
   `hub fleet plan --file lanes.json --profile workstation --manifest .serai/cache/fleets/<name>/manifest.json --json`
   This prints the lane manifest, detached worktree setup commands, stagger offsets, and rendered spawn commands.
2. **Launch through the hub, dry-run by default**:
   `hub fleet launch --file lanes.json --profile workstation --manifest .serai/cache/fleets/<name>/manifest.json --json`
   This delegates the batch and writes the manifest without provisioning or spawning unless explicit flags are present.
   The `--json` envelope is COMPACT by default (counts, manifest path, lane ids, warnings); pass
   `--full` when you actually need the whole `plan`/`localPlan`/`manifest`/`delegation` payload.
   A reader that parses those keys must ask for `--full` or it sees `undefined`.
3. **Provision/spawn directly only for a single attended break-glass lane**:
   `hub fleet launch --file lanes.json --profile workstation --manifest .serai/cache/fleets/<name>/manifest.json --provision --spawn --json`
   The default spawn template is:
   `codex exec --ignore-user-config --enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust --skip-git-repo-check -C {laneDir} -m {model} -c model_reasoning_effort="{tier}" -c mcp_servers={} {prompt}`
   `--ignore-user-config` is the fail-closed boundary: `mcp_servers={}` is an override merged onto the inherited TOML table and cannot by itself erase user-defined servers. Codex still reads authentication and `hooks.json` from `CODEX_HOME`; `--enable hooks` restores hook feature enablement without importing the rest of `config.toml`.
   `--dangerously-bypass-hook-trust` is carried by default because a headless `codex exec` lane can't perform the interactive `/hooks` trust gesture, so without it Codex leaves the enabled Serai hooks INERT and they silently never fire — the flag only runs hooks that are already ENABLED, it enables nothing and bypasses no hub policy.
   Override with `--spawnTemplate` for non-Codex adapters or stub tests; placeholders are `{laneDir}`, `{prompt}`, `{tier}`, and `{model}`. Use `--reasoning` to set the `{tier}` value. On macOS the launcher wraps the rendered command in `caffeinate -i`; on Linux nothing is wrapped (see `fleet-patterns.md` for keeping the host awake). A lane whose environment manifest sets `home: "worktree"` runs with a lane-scoped HOME, so write template paths absolute, not `~/...`.
   For unattended or multi-lane work, omit `--spawn` and let the conductor own spawning as described below.
4. **Watch/status/respawn**:
   Use `hub fleet status --manifest <manifest> --json` for pid/log/check-in liveness. Re-arm a stalled lane without redelegating with `hub fleet launch --manifest <manifest> --only <laneId> --spawn --json`.
5. **Still watch the hub** (blocking): `hub task watch --checkinTimeoutMinutes 5 --json` — answer on `reason: "question"`, collect on `"completion"`, respawn on `"stalled"` (below), relaunch with the returned cursor (`--sinceTime` / `--sinceSequence`).

## Conductor-first operation (v2 P0 — shipped 2026-07-04, ADR codex-fleet-conductor-v2)

The conductor is mandatory for unattended/background or multi-lane runs. It owns the mechanical loop; you own briefs, policy, and escalations.

1. Delegate WITHOUT spawning: `hub fleet launch --file lanes.json --profile workstation --manifest <path> --json` (no `--spawn` — the conductor spawns).
2. Start it: `hub fleet run --manifest <path> --policy policy.json --json`. The daemon journals event-sourced state beside the manifest (`conductor.journal.jsonl`), spawns lanes, watches event-first (realtime nudge + poll fallback), auto-respawns stalls up to `respawn.maxRespawns`, answers ONLY exact-match `answers[]` table questions (ownerOverride, receipt reason `fleet-conductor declared answer table`, confirmed after flush), runs declared per-lane `gates`, and escalates everything else.
3. Block on real decisions only: `hub fleet attend --manifest <path> --ttlMinutes 60 --json` (returns on unanswerable questions, gate failures, quarantines, lane failures, completion; `--seen a,b` skips already-triaged ids).
4. Stop/recover: `hub fleet halt --manifest <path> --reason "..."` (graceful — live lanes settle); after any crash/`kill -9`, `hub fleet resume --manifest <path> --policy ...` replays the journal and reconciles surviving pids.

Policy shape: `{"respawn":{"maxRespawns":2},"answers":[{"questionEquals":"<exact trimmed question>","answer":"..."}],"gates":{"<laneId>":{"command":"...","timeoutMinutes":15}},"pollFallbackSeconds":60,"checkinTimeoutMinutes":5,"finishReconcileSeconds":180,"maxConductorHours":24}` — bounds enforced at parse; a near-miss question escalates instead of fuzzy-matching (declaration, not classifier). `finishReconcileSeconds` (30-3600) sets the all-lanes task-terminality reconcile that finishes a fully terminal fleet even when the watch missed the completions, and `maxConductorHours` (1-168) is the absolute per-generation ceiling; omit either and the conductor derives the cadence from `pollFallbackSeconds` and applies its 24h default — neither can be turned off.

Conductor-era gotchas (all live-proven 2026-07-04):

- **codex-cli cache-TTL death kills EVERY lane ~10min in, mid-run, and it is NOT a network fault** (live-proven 2026-07-23, dogfood-p0-v2: all 4 lanes died within ~10s of each other AFTER producing real work). Symptom in `.err.log`: `codex_models_manager: failed to renew cache TTL: missing field <X> at line N column M`. Root cause: `~/.codex/models_cache.json` is missing a field (e.g. `supports_reasoning_summaries`) on all models that the running codex-cli requires on the PERIODIC cache-TTL renewal — initial model load tolerates the absence, so lanes start and run, then the first renewal (minutes in) hard-kills the session. Diagnosis that distinguishes it from the DNS/throughput outage: measure hub throughput (healthy → not network) and `node -e` the cache to list models missing the field. It is codex GLOBAL state (shared with the operator's other codex work) — do NOT delete/rewrite `models_cache.json` without operator sign-off; surface it and fix the rescued work in the main loop instead. **UPDATE 2026-07-24 — the fault can be STRUCTURAL, and then cache deletion does NOT fix it:** when the OpenAI models API itself stops returning the field, every regeneration reproduces the broken cache (live-proven: a cache "fixed" by deletion overnight was re-broken by the next rewrite; all 8 models missing `supports_reasoning_summaries` again within hours). Check `npm view @openai/codex version` FIRST — a newer stable whose parser tolerates the absence is the real fix (0.145.0 fixed the 0.144.3 strict-parse death; after the upgrade a single lane survived a full multi-renewal run). Patching the field into the cache is only a stopgap that buys one renewal cycle per patch. When it strikes: (1) rescue each lane's worktree diff to a patch BEFORE teardown (lanes produce real work before dying), (2) halt the conductor (respawn just loops into the same death), (3) apply + finish the rescued work yourself — but re-run the FULL typecheck gate, because a lane's test can pass under vitest (no type-check at runtime) while carrying a type error that only `tsc` sees (a real `it.each` tuple-shape error shipped this way).
- **`assignedActor` on EVERY lane is mandatory for dialogue.** The watch's not-self exclusion swallows questions from lanes sharing your actor unless the task carries `assignedActorId` (the carve-out at `delegation-messages.ts` keys on the assignee — setting it to your OWN actor id is sufficient and is the designed solo-operator path). Without it the answer table can never fire and lanes silently proceed on TTL defaults; the daemon warns at startup.
- **codex ≥0.142 streams session output to STDERR.** Liveness by log bytes must sum `.out.log` AND `.err.log` (`classifyFleetLaneLiveness` does; eyeballs often don't — a 0-byte out.log with a busy err.log is a HEALTHY lane, not a zombie).
- **Recorded adapter and spawned process must agree.** The host resolves each lane in this order: lane-local `model`/`tier` → explicit run `--model`/`--reasoning` → the role/category `providerAdapter` → fleet defaults. The resolved adapter is written to the delegated task and the same model/tier render the spawn command and respawns.
- **Governor memory facts**: the governor measures available memory itself (`memory_pressure -Q`/`vm_stat` on macOS, `MemAvailable` from `/proc/meminfo` on Linux) and only falls back to `os.freemem()`, which reports pages-free and badly under-counts (~0.4GB seen on a box with 7GB available). If the probe is unavailable and a small fleet gets blocked, pass the real figure through the `--input '{"freeMemoryBytes":<real>}'` seam.
- **`fleet run` startup can hit the transient `store_hydration_failed` class at dispatch hydration** (before the daemon's own containment); retry once — the pidfile-confirmation makes the failure honest (`started:false` + log path).
- **Collect completions from lane `.out.log` files, not `task messages`** (p8-review/p8-fix, 2026-07-06): `task messages --taskId <lane>` can return `{"messages":[]}` even for lanes that completed successfully — the completion payload lives in the lane's final stdout (`<worktree>/.serai/fleet/<lane>.out.log`), the conductor journal (`taskId` ↔ `runStatus`), and the completion receipts. Read the out.log for the report; treat empty task messages as a collection artifact, not lane silence.
- **An honest-failed lane may be red only on environment-coupled tests** (p8-fix, 2026-07-06): clean fleet worktrees have no repo `.env`, so suites that implicitly depend on it (or flake under N concurrent full gates on one box) fail lanes whose own diffs are sound. Before respawning or discarding: re-run the failing file SOLO in the lane's worktree AND in a sibling worktree without that lane's changes — diff-caused red fails both runs in the lane tree only; env/flake red reproduces (or clears) identically in both trees. Then integrate normally and let the orchestrator's full gate on the main checkout decide.
- **Scoped lane gates false-green — require the owning package's FULL suite** (perf-storage-v2, 2026-07-12; third recurrence): a lane whose completion diagnostics run only targeted test files can settle "succeeded" while its diff breaks sibling suites in the same package (fixture seams like a new required ctx method, changed public return shapes re-pinning `.toBeUndefined()` assertions, type-level breaks that only `tsconfig.test.json` sees). Write lane briefs and per-lane `gates` to run the owning package's full `vitest run` + `tsc -p tsconfig.test.json`, not a file list; the integrator otherwise inherits the red.
- **`completed` ≠ integrated — sweep worktrees at collect time** (perf-storage-v2, 2026-07-12): the conductor's terminal checkpoint (`completed, succeeded: N`) says nothing about whether lane commits landed on main. Unless the program ran `integrate()`, the output sits as unlanded commits in detached worktrees. At collection, run `git worktree list` + `git log origin/main..<lane HEAD>` per lane and either integrate immediately (rebase + ff push) or hand the operator an explicit unintegrated-worktrees list — silent success reads as "shipped" when nothing landed.

## Program-first operation (v2 P1)

Fleet programs are committed ESM modules (`fleets/*.mjs`) executed by the conductor daemon. Prefer them for repeatable campaigns: the program owns deterministic control flow; every reasoning step is still a governed Codex lane.

One-command campaign:

```bash
hub fleet run --program fleets/templates/fix-fleet.mjs --args '{"findings":[...]}' --policy <file> --profile workstation --input '{"freeMemoryBytes":N}' --projectRoot <repo root>
hub fleet attend --manifest <path>
```

Program authoring rules:

- Keep programs deterministic. Do not use `Date.now()` or `Math.random()` to decide whether, when, or in what order to call `lane()`, `gate()`, or `integrate()`; pass variable data through `--args`.
- Put per-lane `answers` in exact-match tables only. Near misses must escalate instead of fuzzy-matching.
- Treat per-lane `gate` as a lane-worktree command. It validates that lane's settled output before integration.
- Reviewer lanes must complete with a `reviewDecision` verdict in their result (a `safeResult` field, not a CLI flag) plus evidence citing the executor's evidence strings VERBATIM. Join verification rejects unanchored approvals. A lane's own `verificationStatus` outranks the verdict: `approve` makes the fleet ready only with `verificationStatus: "passed"`. `failed` or `blocked` (on the reviewer, or on the executor it reviews) is stored as a record but blocks the join and `integrate()` with the code `verification_not_passed`, so a reviewer who could not verify must answer `reject` or `revise`.

Program-era gotchas (all live-proven 2026-07-04):

- **NEVER fresh-start a conductor over an existing journal.** The daemon refuses; use `hub fleet resume --manifest <path>`. A fresh start would double-drive lanes; this was observed as two codex processes racing on one worktree.
- **Pass `--projectRoot <repo root>` when invoking from a subdirectory.** The program verb resolves `.serai/cache` and the integrate cwd from it.
- **WAIT on startup transients.** `store_hydration_failed` / `TimeoutError` bursts are absorbed automatically: 90s pidfile window, up to 3 respawns of a dead child, and 3x retries for delegation/join flushes. `started:false` with "still starting" means wait, not relaunch.
- **Trust the group directory when stdout is empty.** `fleet run` / `fleet resume` can print nothing through a pipe; the truth is `conductor.pid`, `conductor.journal.jsonl`, and `conductor.program.json`.
- **Let `integrate()` do only the mechanical pick.** It cherry-picks succeeded writable lanes onto the invoking repo in `settledAt` order and escalates on the first conflict; read-only lanes never integrate.
