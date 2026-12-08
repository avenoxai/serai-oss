# V0 Test Plan

> **Scope note — the `ws_demo` / `proj_serai` / `agent_*` identifiers below are demo-dataset ids.**
> The runtime no longer seeds demo data by default. Outside opt-in demo mode,
> `createRuntimeStore()` selects a warm mirror (when requested and supplied by the host), explicit
> SQLite (`SERAI_STORE_MODE=sqlite` plus `SERAI_STORE_PATH`), Supabase (when configured), JSONL
> (a bare `SERAI_STORE_PATH`), then in-memory; production refuses the in-memory fallback. A
> repo-local `.serai/config.json` SQLite binding can supply that explicit selection before the
> store is constructed. These backends do not automatically seed `ws_demo`. Run these smoke
> commands with `SERAI_RUNTIME_MODE=demo` to load
> the demo fixtures, **or** substitute your real workspace/project (from `.serai/config.json`) and a
> real actor id. From a checkout already bound to live `.serai/config.json`, add
> `SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1` before demo fixture commands; otherwise the CLI refuses
> explicit `ws_demo` scope instead of silently escaping the live repo binding. If local `.env`
> enables token-required auth, add `SERAI_AUTH_MODE=local` for fixture smoke. Copying demo ids
> verbatim against a live backend fails with `Unknown workspace`.

## Static Gates

The cheap offline measurement skeleton is `pnpm measure:system`; see
[`SYSTEM_MEASUREMENT.md`](SYSTEM_MEASUREMENT.md) for fixture identities, before/after reports,
exit codes and evidence limits. Focused package tests live in
`packages/bench/test/system-measure/{report,run}.test.ts`. This command is measurement, not a
replacement for the static or live gates below, and creates no schedule.
The foreground caller adds `packages/bench/test/system-measure/worker-lineage.test.ts` and
`packages/bench/test/system-measure/bounded-orchestration.test.ts` for original worker provenance,
independent final admission, native artifacts, bounded inventory and real subprocess recovery.

Saved L2 runs can be analyzed without executing agents using `pnpm bench:l2:analyze`;
see [`L2_OUTCOME_ANALYSIS.md`](L2_OUTCOME_ANALYSIS.md). The focused suites are
`packages/bench/test/l2-generalization.test.ts`, `l2-attrition.test.ts`,
`l2-economics.test.ts`, and `l2-outcome-analysis.test.ts`. They cover subgroup
multiplicity/sparse evidence, planned-cohort bounds, recorded-dollar economic
sensitivity, unchanged U/promotion inputs, and the real offline CLI. The checked-in
selection-bias JSON is explicitly synthetic; no paid run or production data is used.

Offline context diagnostic coverage is additionally exercised by
`packages/bench/test/diagnostic-coverage.test.ts`, `test/corpus-quality.test.ts`,
`test/context-sensitivity.test.ts` and `test/system-measure/context-diagnostics.test.ts`
(the last three paths are relative to `packages/bench`). These tests preserve raw missing and
failed claims across report projection, validate source/split/label identity, and execute
weakened/severed and budget-pressure conditions without changing production tuning. CLI
`test/bench-run.test.ts` proves the ordinary bench payload and human readout; the existing
SystemEval L0, measure-all and truth-run tests cover the release projection. New holdout retrieval
shortfalls are reported as measurement failures, not weakened labels or frozen score changes.

- `pnpm test`
- `pnpm typecheck`
- `pnpm build`

### Offline schema assurance and evidence

`pnpm db:check:effective --out /tmp/serai-effective-schema.json` executes every authored migration, in order and unchanged, in a fresh disposable PostgreSQL engine. It records the effective catalog after each migration, including constraint validation, final function bodies, RLS/policy/trigger state, grants and role membership. Negative engine fixtures cover late replacement/removal and privilege changes; selected Serai probes exercise CAS, append-only writes, workspace isolation, named constraints and new-table RLS. Failures retain source hashes and last-change provenance, including dropped-object tombstones. See [EFFECTIVE_SCHEMA_ASSURANCE.md](EFFECTIVE_SCHEMA_ASSURANCE.md).

`pnpm db:evidence --effective /tmp/serai-effective-schema.json --json` combines that report with the reviewed authored/applied/pending declaration. Optional captured ledger and exact-queue fixtures are independently byte-bound, dated and checked for disagreement. It never contacts a hosted database or grants apply authorization. See [MIGRATION_EVIDENCE.md](MIGRATION_EVIDENCE.md). Use a new output path for each effective run; the writer refuses to overwrite an existing report.

Focused regression commands:

```sh
node --test scripts/check-effective-schema.test.mjs
node --test scripts/migration-evidence.test.mjs scripts/check-migration-content-drift.test.mjs scripts/check-catalog-drift.test.mjs scripts/supabase-cli-splitter.test.mjs
```

The engine suite tests healthy and intentionally broken disposable chains; it does not pin a known grant defect as correct. A successful engine regression suite does not imply the complete Serai chain passed every safety check. The full-chain command fails on discovered grant gaps until separately reviewed forward migrations resolve them. Imported SQLite genesis/schema evidence continues to come from the existing import verifier; neither these reports nor object-presence probes promote runtime enforcement from unknown.

New test files are handed to the integration owner for registry regeneration: `scripts/check-effective-schema.test.mjs` and `scripts/migration-evidence.test.mjs` belong to `standalone`. The lane does not edit registry or ratchet pins.

`pnpm test` has two legs: the **standalone gate** (`node scripts/run-standalone-tests.mjs`) followed
by `pnpm -r --workspace-concurrency=1 test` for the workspace vitest suites.

The standalone gate covers every tracked `node:test` suite that lives outside a pnpm workspace —
`scripts/` and `fleets/` — which no vitest `include` glob can reach. **Its file list is derived from
`scripts/test-registry.json`, never hand-typed.** The runner selects every entry mapped to gate
`standalone`, refuses to start if any of them is missing or carries an extension `node --test`
cannot load, and runs suites that reach TypeScript source (a `.ts` specifier, or a `.js` specifier
whose only on-disk twin is `.ts`) in a second batch under the repo-pinned `tsx` loader.
`node scripts/run-standalone-tests.mjs --list` prints the exact selection.

`node scripts/check-test-registration.mjs` enforces both halves: every tracked test file has a
registry entry, **and** the gate that entry names can actually execute it. Tracked TypeScript discovery includes both
`.test.tsx` and `.spec.tsx`; omitting a JSX suite from the registry fails by its exact path. Registration alone is not
coverage: before this check existed, eight files registered `standalone` were run by nothing while
the registry reported 100% registered.

Every gate is classified: either the checker proves executability mechanically, or the gate carries a
written reason in `EXECUTABILITY_UNVERIFIED_GATES` for why it does not yet. All seven are proven
today — that map is empty — each against the runner that would actually have to run the file:

| Gate | Runner | What the checker proves for an entry |
| --- | --- | --- |
| `standalone` | `scripts/run-standalone-tests.mjs` | The entry survives the runner's selection (it exists, and its extension is one `node --test` can load), **and** the root `test` script invokes that runner unconditionally and `&&`-chained. A trailing `--list` (prints the selection, runs no suite), `\|\| true` (discards the verdict), `;` (a failure does not stop the script) or a `\|\|` prefix (may never run) all read as wired under a substring test and enforce nothing, so the wiring check rejects them. |
| `package` | `pnpm -r test` → vitest | The entry sits under a pnpm workspace from `pnpm-workspace.yaml` whose `vitest.config.ts` `include` glob matches it. The glob translation matches dot-directories and dotfiles, because vitest passes `dot: true` to its globber and therefore collects them; a translation that refused them would report a runnable file as unexecutable. |
| `fast` | `scripts/quality-fast.mjs` | The runner's source names the entry in a position that runs it — by repo-relative path, or by workspace-relative path alongside that workspace's package name (`--filter @serai/core test -- test/ci-workflow.test.ts`). |
| `db-live` | `scripts/db-quality-ratchet.mjs` | The same literal-list proof as `fast`. These two are hand-typed file lists, the exact shape that produced the standalone outage, so relabelling a registered file into one of them goes red instead of going dark. |
| `python` | `package.json` `test:python` | Some command in the script executes the entry: a literal `python3 -m unittest <file>` argument, or a pytest path that contains it **and** a basename pytest collects by default (`test_*.py` / `*_test.py`) **and** no directory on the way down that pytest's default `norecursedirs` skips (`build`, `dist`, `node_modules`, `venv`, `CVS`, `_darcs`, `{arch}`, `*.egg`, any dot-directory). A `conftest.py` or helper inside the pytest tree is not collected and therefore not proven. |
| `release` | `package.json` `verify:release` | Some command in the script executes the entry (`node <script>`). The gate otherwise aggregates other gates, whose entries are proven under their own gate. |
| `e2e` | `package.json` `test:e2e` → Playwright | Playwright owns discovery through its own config, so the checker follows the chain instead of a path list: exactly one `pnpm --filter <package> <script>` hand-off, a workspace script that runs a whole-tree `playwright test` (a path filter after `test` disqualifies it), and one literal `testDir` in that workspace's Playwright config with no `testMatch`/`testIgnore` override. The entry must then live in that tree under a name Playwright's default `testMatch` collects (`**/*.@(spec\|test).?(c\|m)[jt]s?(x)`), so a helper or fixture beside the specs is not proven. Any unreadable hop fails the entry closed, naming the gate, the file and the hop. |

Three rules keep those proofs honest:

- **`node --check` is not execution.** It parses a file and exits; nothing inside it runs. A gate
  runner can syntax-check many more scripts than it executes, so counting a `--check` mention as
  proof would let a file that is only parsed be registered `fast` and go dark behind a green check.
  (`scripts/quality-fast.mjs` parses twenty-one scripts and executes far fewer. It no longer spells
  those twenty-one out: one `scripts/check-javascript-syntax.mjs` child parses the inventory that file
  exports, in a single Node process, and that file is not a gate runner the registration checker
  reads — so the fast runner names only files it executes, and a parse-only script registered `fast`
  is reported because nothing names it.) Every mention-based proof therefore blanks what a `--check` governs
  before looking for the file — the rest of the enclosing array literal or shell command, not just
  the next token, because a node flag between the `--check` and the path (`["--check",
  "--experimental-vm-modules", "x.test.mjs"]`) does not make the file run either. A trailing
  `--check` that is the *script's own* flag (`node scripts/surface-parity-inventory.mjs --check`)
  governs no argument, so that run still counts, and node's short `-c` is honoured only where node
  is visibly the program — otherwise a `vitest -c <config>` would blank the rest of that command and
  report a file the gate really does run as unexecutable.
- **A runner that `--check`s a computed list proves nothing by mention.** Collapse a column of
  identical `--check` lines into `for (const file of FILES) run("node", ["--check", file])` and the
  paths move into a list, inside the runner, that reads exactly like a list of files the runner
  executes. The checker cannot tell
  the two apart, so it stops trusting mentions in that runner entirely and fails the gate closed,
  naming the runner and the gate. Keeping `--check` targets written out — or, as the fast gate
  does, keeping the parse-only inventory out of the runner's own source altogether — is what keeps
  the `fast` and `db-live` proofs meaningful.
- **A command shape the parser does not understand proves nothing.** For the script-backed gates
  each command in the package.json script is parsed (`node <script>`, `node --test`, `node --check`,
  `python -m unittest`, `pytest`, `vitest`) using explicit option allowlists. Unknown options,
  help/list/inline modes and test selectors contribute no coverage. Only established value-taking
  options are consumed; custom Node loaders, preloads, reporters and env files are refused because
  they can suppress execution themselves (the pinned `tsx` import and builtin `fs` preload are
  supported). Vitest reporters must be one of `default`, `basic`, `blob`, `verbose`, `dot`,
  `json`, `tap`, `tap-flat`, `junit`, `hanging-process`, or `github-actions`. Playwright
  reporters must be `list`, `line`, `dot`, `json`, `junit`, `null`, `github`, `html`, or
  `blob`; every name in a comma-separated list is checked. Both `--reporter=name` and
  `--reporter name` are supported; custom modules, paths and unknown names prove nothing.
  Output-file/directory options remain paths and do not share reporter validation.
  Python `-W` accepts only an exact action (`default`, `error`, `ignore`, `always`,
  `module`, `once`), optionally followed by `::<category>`, where category is one of
  `Warning`, `UserWarning`, `DeprecationWarning`, `PendingDeprecationWarning`,
  `SyntaxWarning`, `RuntimeWarning`, `FutureWarning`, `ImportWarning`, `UnicodeWarning`,
  `BytesWarning`, or `ResourceWarning`. Attached, split and clustered spellings share
  this grammar, including `-Wignore::DeprecationWarning` and `-BW ignore::DeprecationWarning`.
  Abbreviations, message/module/line fields, and dotted categories (which Python imports
  during startup) are refused. Runtime sentinel tests cover every accepted builtin
  reporter and warning action/category, plus complete-registry sabotage fixtures.
  Shell proofs accept only simple `&&` chains, with no expansions, redirections or
  unsupported wrappers/builtins before the claimed command. Standalone wiring compares the exact
  parsed argument vector, so an `echo` argument quoting the runner or `command exit 0` cannot
  certify execution. `python -m unittest discover` walks a tree by pattern instead of taking
  entry points, so its positionals are a subcommand and option values and it proves nothing either,
  and a `cd` invalidates every command after it because the same repo-relative path then resolves
  somewhere else. An entry relabelled into `python` or `release` fails with the gate and the file
  named, instead of passing because the label looked plausible.

The exact database-push boundary has two network-free, fake-executable suites. **Both are inside the
standalone gate, so `pnpm test` runs them**; the individual commands below remain valid for a
focused re-run:

- `node --test scripts/db-push-exact.test.mjs` proves inspection one, finalized authorization, inspection two, and mutation share one snapshot root and exact migration/config bytes; it covers pre-existing plus first-inspection-created/refreshed `pooler-url`, original-tree replacement before/after the first inspection, option/env redirect denial, closed stdin, auth-env stripping, exact mutation exit propagation, cleanup, and postflight ordering.
- `node --test scripts/db-push-guarded.test.mjs` proves snapshot authorization/root binding, `0700`/`0400` and no-follow regular-file capture, `project-ref` + `pooler-url`, seed/schema path and glob manifests, benign non-filesystem inline TOML tables, dynamic/escape/symlink/non-regular rejection, every original input identity recheck, queue drift, tampering, cleanup, and postflight failure propagation.

Neither suite invokes a real Supabase executable, database, network, operator home, or deployment path; all execution seams are fixture-injected.

`pnpm verify:full` runs `pnpm build` **before** `pnpm test`. Two apps/cli suites are build-gated and
skip themselves when `dist` is absent — `test/bundle-parity.test.ts` (the `dist/hub-hook.js` vs
`dist/hub-hook.bundle.mjs` byte-identical hook decision) and `test/bench-hook-latency-json.test.ts` —
so a test-then-build order left them dark on a fresh checkout and in CI, and compared a previous
build's artifacts to each other on a machine that had one.

### Landing reviewed trains through runner FULL

`pnpm land:queue [branch|base..tip]` previews a reviewed linear train without fetching,
writing refs, creating a worktree or calling GitHub. Add `--apply` to fetch `origin/main`,
rebase in a temporary detached worktree (keeping the caller's branch intact), and push a
fresh `land/<name>-<unique>-<shortsha>` candidate. Branch inference happens after the
apply-mode fetch; explicit ranges retain their endpoints. Empty input commits and
commits made empty by replay are refused before any candidate push. The existing
`full.yml` workflow runs FULL on the dedicated self-hosted runner pool. The queue waits for that exact SHA and
branch's push run, requiring every workflow-derived job/shard and required named step
to succeed, including `FULL ready`; local focused
checks remain feedback, while this runner result authorizes landing.

After green, the queue fetches main again and uses a normal fast-forward push of the
checked SHA. If main advanced, including a rejected push race, it rebases and obtains a
new candidate and FULL result, bounded by `--attempts` (default 3). It confirms the SHA
is an ancestor of fetched `origin/main` before deleting the landed candidate branch.
Conflicts stop without altering the caller's train. Red, timed-out and superseded
candidate branches remain available for diagnosis. No local FULL command is run and
Git hooks remain enabled with the CI-aware shared hook documented below; use a
clean checkout and keep untracked comment files outside it.

Example: `pnpm land:queue reviewed-train --name fixes --apply --timeout 7200`.
`--timeout` is the CI wait budget in seconds per candidate; `--poll` defaults to 15
seconds. Optional `--close 12,13 --comment-file /tmp/landing-comment.md` comments and closes
only after confirmed landing. Exit codes are 1 for other errors, 2 for a rebase
conflict, 3 for CI red/unavailable gate evidence, 4 for CI timeout and 5 for exhausted
main-movement attempts. A post-landing cleanup/comment failure returns 1 after printing
the confirmed landed SHA, so inspect that output before retrying.

For a red FULL run, the queue prints each failed job's last 80 log lines and retains
the complete retrieved failed-step log in a private directory under the common Git
directory. Each `Full failed-step log:` line names the local file; it survives temporary
train cleanup, so failures omitted by the console tail remain available for diagnosis.
If local persistence fails, the tail is still printed and the CI result remains red.

The built-core consumer suite reuses the normal content-checked incremental compiler
and output finalizer. It still invokes TypeScript and repairs missing outputs; one
shared 60-second preparation deadline covers compilation, repair and commit lookup.
This avoids recompiling unchanged core from scratch after FULL's dependency build.

Focused, network-free coverage: `VITEST_MAX_FORKS=2 node --test --test-concurrency=1 scripts/land-queue.test.mjs scripts/verify-fast-push.test.mjs`.
The suite uses bare fixture origins, temporary clones/homes and a fake `gh`, covering
green landing, CI red/log tails, main movement, conflicts, dry-run, exhausted retries,
wrong candidate identity, missing/skipped jobs and post-landing PR closure.

### Wall-clock timing evidence

Every latency assertion in the repo is positively opt-in — `apps/cli/test/hook-latency.perf.test.ts`,
`apps/cli/test/hook-startup.perf.test.ts`, `apps/cli/test/vault-sync.test.ts`,
`packages/core/test/policy-cedar.test.ts` and `packages/core/test/obsidian-vault.test.ts` all hide
their timing lane behind `describe.runIf(process.env.SERAI_RUN_WALL_CLOCK_BENCHMARKS === "1")`. That
default is deliberate and stays: raw scheduler time must never fail a functional suite on a noisy
machine. Its cost was that ABSENCE looked exactly like SUCCESS — a suite that never executed a
single timing lane reports the same nothing as a suite that ran them all and passed, so a green run
proved nothing about latency.

Timing evidence is therefore now something a run must produce positively, not something inferred
from silence. Setting `SERAI_PERF_TIMING_RESULT=<path>` alongside `SERAI_RUN_WALL_CLOCK_BENCHMARKS=1`
makes the two CLI hook lanes append a record to that artifact —
`ok` with the measured numbers when the lane measured AND met its budget, otherwise `skipped` or
`failed` with the reason (opt-in off, `dist` absent, budget blown, lane timed out). The status is
derived from the vitest task result, so a lane that times out while its body runs to completion
still reports `failed`. Without `SERAI_PERF_TIMING_RESULT` the emitter is a hard no-op and the
default suite is unchanged.

The default required set covers **only the two CLI hook lanes**. The opt-in timing
cases in `packages/core/test/policy-cedar.test.ts`, `packages/core/test/obsidian-vault.test.ts`,
and `apps/cli/test/vault-sync.test.ts` do not emit this artifact, so a default VALID result
makes no claim about those three budgets. An all-five job must first wire their producers
and select all five lane IDs; adding absent producers to the default set would invalidate
every hook-only result. `--lanes` requires a following value; missing, empty, or flag-shaped values are usage errors. No CI gate currently calls this consumer.

The consumer refuses to read absence as a pass:

```
pnpm --filter @serai/bench perf:timing-status --result <path> [--lanes a,b]
```

`readPerfTimingStatus` (`packages/bench/src/system-eval/perf/timing-status.ts`) resolves INVALID —
exit 2, the perf gate's own INVALID code — for an absent, empty, unparseable, or wrong-schema
artifact; for an empty lane list; for any required lane the artifact never mentions; for any lane
reporting `skipped` or `failed`; for a lane claiming `ok` with no finite measurement; for duplicate
lane records; and for an empty required-lane list, so `--lanes ''` cannot buy a free pass. VALID
requires every required lane present, `ok`, and carrying numbers. It never throws, so a job cannot
swallow a crash and read green. Coverage:
`packages/bench/test/system-eval/perf/timing-status.test.ts` (reader + CLI) and
`apps/cli/test/perf-timing-evidence.test.ts` (emitter, plus the cross-package literal pin that keeps
the two halves' schema version and lane ids in sync).

The scheduled job that runs the timing lanes on a fixed runner and feeds this check is not wired:
repository workflows are disabled by operator direction, so `.github/workflows` is untouched here
and the consumer is available for the job that eventually calls it.

## Repo Binding UX Gates

Unbound-repo UX v1 has one shipped core invariant and several surface
degradation gates. Verify the resolver matrix from
`docs/architecture/adr-serai-unbound-repo-ux-v1.md`: bypass marker or
`SERAI_BYPASS=1` → `bypassed`; repo-local `.serai/config.json`, bounded to the
nearest git root, → `bound`; explicit `~/.serai/config.json` from
`hub init --global` → `bound`; git repo with no local/home config → `unbound`;
loose cwd with no binding → `unbound`.

The shipped Lane 1 regression is load-bearing: a durable
`~/.serai/agent.<surface>.json` token in an unbound git repo authenticates
identity only and never supplies project scope. Scoped CLI verbs should return a
structured `repo_unbound` envelope with a `hub connect` hint, while exempt setup
and diagnostic verbs still work unbound. Planned v1 gates should also cover
unbound/bypassed hook fast-exit, the one-time SessionStart offer, MCP structured
unbound onboarding, `hub connect --never`, the conditional global
`~/.claude/CLAUDE.md` block, and `disconnect --purge` global-hook removal.

## CLI Smoke

- `pnpm --filter @serai/cli dev status --json`
- `pnpm --filter @serai/cli dev agent-first --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --json`
- `pnpm --filter @serai/cli dev agents --workspace ws_demo --project proj_serai --json`
- `pnpm --filter @serai/cli dev identify-agent --workspace ws_demo --project proj_serai --actor agent_hermes --surface hermes --json`
- `pnpm --filter @serai/cli dev agent-heartbeat --workspace ws_demo --project proj_serai --actor agent_hermes --surface hermes --presence online --json`
- `pnpm --filter @serai/cli dev versions --workspace ws_demo --project proj_serai --json`
- `pnpm --filter @serai/cli dev version --workspace ws_demo --project proj_serai --actor agent_codex --resourceKind memory --resourceId memory_surfaces --name "agent.surfaces" --description "Smoke version" --content '{"ok":true}' --json`
- `pnpm --filter @serai/cli dev checkpoint --workspace ws_demo --project proj_serai --actor agent_codex --name "Smoke checkpoint" --resourceKind memory,skill --json`
- `pnpm --filter @serai/cli dev rollback-plan --workspace ws_demo --project proj_serai --actor agent_codex --checkpointId checkpoint_v0_skeleton --json`
- `pnpm --filter @serai/cli dev context --workspace ws_demo --project proj_serai --surface codex --task "prepare connector plan" --json`
- Session intent lens: `pnpm --filter @serai/cli dev context-frame --workspace ws_demo --project proj_serai --surface codex --task "read this" --intent "security review" --json` → assert `intent.active:true`, `intent.appliedTo` includes `retrieval-query`/`retrieval-budget`/`tool-hints`, and the budget tier rises vs. the same call without `--intent`. Paste a fake `sk-…` secret as `--intent` and assert `intent.redacted:true` with the secret absent from `intent.text`/`tokensPreview`.
- Worklog smoke (use one persistent store/scope): `hub log --kind milestone --title "Worklog smoke" --summary "Append, read, and boot digest should all see this direction entry." --json` → `hub worklog --json` returns it newest-first → `hub session-start ... --json` or `hub context-frame ... --json` exposes `worklogDigest` / `Worklog (recent direction):`.
- `pnpm --filter @serai/cli dev mem0-status --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --json`
- Agent-generated path: `mem0 init --agent --agent-caller codex --json > /tmp/serai-mem0-output.json`
- Existing-account path: capture the existing key output securely and pass `--mem0UserId <existing-mem0-user-id>` to bind future V3 traffic. Legacy records without Serai workspace metadata must remain excluded from live provider recall; migrate them with the explicit import steps below.
- `pnpm --filter @serai/cli dev mem0-bootstrap --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --mem0OutputPath /tmp/serai-mem0-output.json --ownerEmail owner@example.com --mem0UserId <existing-mem0-user-id> --json`
- Export the existing account's records to `/tmp/serai-mem0-records.json` with `mem0 list --json` or `mem0 export`; keep the dump outside the repository.
- Plan the legacy import without writes: `pnpm --filter @serai/cli dev mem0-import --workspace ws_demo --project proj_serai --actor agent_codex --recordsFile /tmp/serai-mem0-records.json --json` → assert `mode:"plan"`, inspect `planned`/`skipped`, and confirm secret-shaped or oversized records are rejected.
- Apply the reviewed import: `pnpm --filter @serai/cli dev mem0-import --workspace ws_demo --project proj_serai --actor agent_codex --recordsFile /tmp/serai-mem0-records.json --apply --json` → assert `mode:"apply"`, scoped native `memoryIds`, and idempotent `alreadyImported` results on a second run.
- `pnpm --filter @serai/cli dev mem0-offload-plan --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --json`
- Run `pnpm --filter @serai/cli dev mem0-offload --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --namespace project.fact --subject "Memory MVP" --content "Serai uses mem0 for MVP recall quality." --confidence 0.9 --originPath docs/PRD.md --sourceReceipt <receipt-id> --json` (cite a receipt that established the fact; an offload without one is rejected as a definitive no-effect) → assert the first result is `decision:"needs_approval"` with both `approval.id` and `resumeHandle`; no provider write or offload confirmation has happened yet.
- Approve that exact request: `pnpm --filter @serai/cli dev approval decide --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --approval <approval.id> --decision approve --reason "Mem0 smoke reviewed" --ownerOverride --json`.
- Resume the persisted invocation, without resupplying its arguments: `pnpm --filter @serai/cli dev invocation-resume --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --handle <resumeHandle> --json`.
- Confirm the resumed result is terminal `executed` and `providerAcknowledgement.status` is `succeeded` with a non-empty `eventId` and `externalMemoryIds`; only then may `candidateStatus` be `offloaded`. A timeout or failed provider event must leave the candidate unconfirmed.
- In the protocol-level Mem0 tests, confirm the write request URL is `https://api.mem0.ai/v3/memories/add/`; search/list descriptors put `user_id`, `agent_id`, and `app_id` inside V3 `filters` rather than at the top level; `agent_id` falls back to the requesting Serai `actorId` but preserves a configured connection `mem0AgentId`; and post-fetch admission enforces the exact Serai workspace/project/actor metadata boundary. Cover missing, malformed, mismatched, and matching workspace/actor stamps, exact matching for project-stamped hits (including rejection from global scope), and the workspace-global meaning of an omitted project stamp.
- `pnpm --filter @serai/cli dev souls --workspace ws_demo --project proj_serai --surface codex --lifecycle session-start --json`
- `pnpm --filter @serai/cli dev soul --workspace ws_demo --project proj_serai --actor agent_codex --name "Draft Soul" --description "Smoke persona" --body "Keep it operational." --mode session-start --json`
- `pnpm --filter @serai/cli dev soul-event --workspace ws_demo --project proj_serai --actor agent_codex --resourceId soul_echo --eventType human-note --subject "Prefer concise closeouts" --json`
- `pnpm --filter @serai/cli dev tools --workspace ws_demo --project proj_serai --json`
- `pnpm --filter @serai/cli dev invoke-tool --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --tool github.push_branch --input '{"repo":"avenox/serai","branch":"main"}' --json`
- `pnpm --filter @serai/cli dev invoke-tool --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --tool hub.get_context --input '{"task":"fetch https://unknown-egress.example/private"}' --json`
  - Expected: `decision` is `needs_approval`; `inspection.summary.hasUnknownEgress` is `true`; the auto-created approval includes the egress reason with redacted evidence.
- `SERAI_STORE_PATH=/tmp/serai-store.jsonl pnpm --filter @serai/cli dev memory --workspace ws_demo --project proj_serai --actor agent_codex --subject "JSONL smoke" --content "Cross-process writes replay into context." --json`
- `SERAI_STORE_PATH=/tmp/serai-store.jsonl pnpm --filter @serai/cli dev context --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --limit 50 --json`
- `pnpm --filter @serai/cli dev context --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --collectionLimits receipts=40,facts=4,tools=12 --json`
- `SERAI_STORE_PATH=/tmp/serai-runs.jsonl pnpm --filter @serai/cli dev run-start --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --title "Smoke run" --idempotencyKey smoke-run --json`
- `SERAI_STORE_PATH=/tmp/serai-runs.jsonl pnpm --filter @serai/cli dev run-event --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --runId <run-id> --runEvent ContextCompiled --input '{"contextSnapshotId":"snap_smoke"}' --json`
- `SERAI_STORE_PATH=/tmp/serai-runs.jsonl pnpm --filter @serai/cli dev run-timeline --workspace ws_demo --project proj_serai --actor agent_codex --runId <run-id> --json`
- `SERAI_STORE_PATH=/tmp/serai-runs.jsonl pnpm --filter @serai/cli dev policy-timeline --workspace ws_demo --project proj_serai --actor agent_codex --runId <run-id> --json`
- `pnpm --filter @serai/cli dev diagnostics --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --json`
- `pnpm --filter @serai/cli dev diagnostics --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --bundle --path /tmp/serai-diagnostics.json --json`
- `pnpm --filter @serai/cli dev hooks --workspace ws_demo --project proj_serai --json`
- `pnpm --filter @serai/cli dev hook-start --workspace ws_demo --project proj_serai --surface codex --task "prepare connector plan" --json`
- `pnpm --filter @serai/cli dev hook-pretool --workspace ws_demo --project proj_serai --surface codex --tool github.push_branch --json`
- `pnpm --filter @serai/cli dev hook-posttool --workspace ws_demo --project proj_serai --surface codex --tool hub.get_context --content '{"ok":true}' --json`
- `pnpm --filter @serai/cli dev hook-stop --workspace ws_demo --project proj_serai --surface codex --json`
- `pnpm --filter @serai/cli dev approval --workspace ws_demo --project proj_serai --actor agent_codex --tool github.push_branch --risk write --reason "ship skeleton branch" --json`
- `pnpm --filter @serai/cli dev skill --workspace ws_demo --project proj_serai --actor agent_codex --name "repo skeleton completion" --json`
- `pnpm --filter @serai/cli dev skill-forge --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --task "upgrade Skill Forge" --loadedSkill "serai-skill-forge" --subject "Hermes-style skill review should prefer updates and support files" --sourceReceipt receipt_context,receipt_approval --forceSkill --json`
- `pnpm --filter @serai/cli dev skill-validate --name "serai-skill-forge update" --description "Validate package safety." --content "# Safe skill" --json`
- `pnpm --filter @serai/cli dev skill-curation --workspace ws_demo --project proj_serai --json`
- `pnpm --filter @serai/cli dev register-mcp --workspace ws_demo --project proj_serai --actor agent_codex --name "Local Analytics MCP" --transport stdio --endpoint "mcp://analytics" --json`
- `pnpm --filter @serai/cli dev register-mcp --workspace ws_demo --project proj_serai --actor agent_readonly --name "Blocked MCP" --transport stdio --endpoint "mcp://blocked" --json`
- `pnpm --filter @serai/cli dev enable-connector --workspace ws_demo --project proj_serai --actor agent_codex --provider composio --name apollo --toolSlug PEOPLE_SEARCH --risk external --json`
- `pnpm --filter @serai/cli dev extensions catalog --workspace ws_demo --project proj_serai --actor agent_codex --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev extensions install --workspace ws_demo --actor agent_codex --catalogEntryId ext_cat_remote_mcp_http --credentialRefs '{"authorization":"vault://supabase/mcp/remote-http"}' --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev extensions bind --workspace ws_demo --project proj_serai --actor agent_codex --installId <install-id> --toolSlug search --allowedSurfaces codex,mcp --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev extensions activate --workspace ws_demo --project proj_serai --actor agent_codex --bindingId <binding-id> --session session_smoke_extensions --surface codex --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev extensions readiness --workspace ws_demo --project proj_serai --actor agent_codex --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev acp descriptor --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --session session_smoke_extensions --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev acp session --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --session session_smoke_extensions --providerAdapter zed --json`
- `SERAI_STORE_PATH=/tmp/serai-extensions.jsonl pnpm --filter @serai/cli dev acp invoke --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --acpSessionId <acp-session-id> --tool remote.search --input '{"query":"goose"}' --json`
  - Expected: the descriptor contains only active, scoped, ready tools for the actor/surface/session; no `vault://` credential refs are present; invocation routes through `hub_invoke_tool` and returns Serai-owned approval state for external tools.
- `pnpm --filter @serai/cli dev add-skill --workspace ws_demo --project proj_serai --actor agent_codex --name "agent-owned-demo-skill" --description "Permissioned skill smoke." --reason "Verify agent self-service." --sourceReceipt receipt_context --json`
- `pnpm --filter @serai/cli dev handoff-open --workspace ws_demo --project proj_serai --actor agent_codex --targetSurface claude-code --task "continue verification" --subject "Carry current receipt and file refs forward" --fileRef packages/core/src/store.ts,packages/core/src/tool-router.ts --json`
- `pnpm --filter @serai/cli dev handoff-load --workspace ws_demo --project proj_serai --actor agent_claude_code --surface claude-code --resourceId <handoff-id> --json`
- `pnpm --filter @serai/cli dev encryption --workspace ws_demo --project proj_serai --json`
- `pnpm --filter @serai/cli dev encrypt --workspace ws_demo --project proj_serai --content "sensitive project note" --json`
- Hydration diets are recorded, not only declared: `apps/cli/test/hydration-dispatch-observed.test.ts` drives the real `Hub.dispatch` over an isolated JSONL store (fixture HOME, network-rejecting `fetch`) and fails on any read whose production owner facet (derived from `supabase/refresh.ts`, including the live refresh's audience expansion) the dispatch diet does not select. Coverage is explicitly partial — only the listed commands reach a handler; every registered spelling is checked on the denial arm only. Deliberate out-of-diet reads live in its `knownOutOfDietReads` ratchet with a reason. Set `SERAI_HYDRATION_CENSUS_OUT=<path>` to write the per-command observations.

## MCP Smoke

Run:

```bash
SERAI_RUNTIME_MODE=demo pnpm --filter @serai/cli dev mcp serve
```

This exercises the CLI-hosted MCP server entry used by client registration
(`hub mcp serve`). Do not use `pnpm --filter @serai/mcp-server dev` as the
registered client command; it is a monorepo-only dev script.

Session intent over MCP: `hub_session_start`, `hub_get_context_frame`, and `hub_hook_event` all accept `sessionIntent`. Call `hub_session_start({ sessionId: "session_docs", sessionIntent: "docs only" })` and assert the returned `frame.intent.active:true` with the same intent the frame path produces; a follow-up `hub_hook_event({ eventName: "UserPromptSubmit", sessionId: "session_docs", /* no sessionIntent */ })` reuses the bound intent. A start call without `sessionId` may use the intent for that response, but must not persist a reusable binding.

Expected eagerly-registered tools — the lazy bootstrap manifest (≤8):

- `hub_session_start`
- `hub_get_context_frame`
- `hub_hook_event`
- `hub_invoke_tool`
- `hub_request_approval`
- `hub_load_tools`
- `hub_identify_agent`
- `hub_create_hub_token`

The stdio server is **lazy** (Context Economics). Only the bootstrap set above is
registered eagerly (`BOOTSTRAP_TOOLS`, `apps/mcp-server/src/tool-domains.ts`). Every
other `hub_*` tool (~200 across ~25 domains) is deferred and materialized on demand via
`hub_load_tools(domain)`, guided by the `recommendedToolSets` returned from
`hub_session_start`. So a bare `ListTools` should return ONLY the bootstrap manifest;
tools such as `hub_get_context`, `hub_record_memory`, `hub_open_handoff`,
`hub_list_versions`, `hub_get_soul_context`, `hub_acp_descriptor`, etc. appear only after
their domain is loaded. (`hub_get_context` is additionally the legacy flat-bundle twin and
stays disabled on modern MCP surfaces unless `SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1`.)

Smoke: call `hub_session_start`, read `recommendedToolSets`, call `hub_load_tools` for one
domain, then confirm that domain's tools become callable while unrelated domains stay
deferred.

The MCP server uses stdio, so full interactive verification should be done from an MCP client or inspector.

`hub_invoke_tool` returns an `inspection` trace by default. The **public** tool contract
accepts NO caller-supplied inspection options: the stdio schema is `z.object({})`
(`toolInspectionOptionsSchema`, `apps/mcp-server/src/server-context.ts:348-353`) and the
HTTP tunnel explicitly rejects `inspection: false`, `inspection.knownDomains`, and
`inspection.forceInspectorError` (`apps/mcp-server/src/http.ts` `inspectionOptions`).
`knownDomains` / `forceInspectorError` are **internal test-only knobs** on the core
`ToolInspectionOptions` type — core tests exercise them directly; they must never be
reachable from a public surface (forcing a block-capable inspector to error would downgrade
a hard `block` to `needs_approval`). MCP clients should surface `inspection.summary` and the
result reasons when a call returns `needs_approval` or `blocked`.

## Web Smoke

Run:

```bash
pnpm dev:web
```

If `pnpm build` was run while the dev server was alive, restart `pnpm dev:web` before browser verification because Next can mutate `.next` and leave the dev server with stale chunks.

Verify `http://localhost:3000/command-center`, `http://localhost:3000/agents`, `http://localhost:3000/memory`, `http://localhost:3000/skills`, `http://localhost:3000/soul`, `http://localhost:3000/runs`, `http://localhost:3000/capabilities`, and `/api/diagnostics?workspaceId=ws_demo&projectId=proj_serai&actorId=agent_codex`.

Expected dashboard sections:

- workspace/project command strip
- agent-first contract
- agent surfaces
- project context
- approval queue
- receipt ledger
- run timeline
- diagnostics export
- inspection summaries on approval details and `ToolInspectionCompleted` run/policy timeline rows
- agent harness
- memory/facts
- mem0 provider account, owner claim command, and first-run offload
- Soul persona profiles and evolution events
- skill forge
- skill candidates, forge rules, and curation plan
- version checkpoints
- context sources
- integrations/tool catalog
- extension lifecycle with installed, needs_credentials, degraded, disabled, and not_installed states
- encryption boundary
- seats/roles

## Supabase Schema Check

Persistence validation should apply the migrations to a disposable Supabase branch or local database before production use.

Manual flow:

```bash
pnpm db:push
pnpm db:seed
pnpm db:ping
pnpm db:smoke:store --skip-db-push --skip-seed
```

The smoke writes a memory, approval, idempotent receipt, and hook event through `SupabaseHubStore`, then refreshes from Supabase and verifies the memory is readable back with an intact `receiptHash` chain and the hook event has a persisted receipt link. If you want the smoke to own the full disposable-DB setup, omit `--skip-db-push --skip-seed`.

For safety, `db:smoke:store` refuses non-local Supabase URLs unless `--allow-shared-db` or `SERAI_ALLOW_SHARED_SUPABASE_SMOKE=1` is set. Prefer a local Supabase database or disposable branch.

The schema check includes `supabase/migrations/20260516000100_initial_hub_schema.sql`, `supabase/migrations/20260517000200_skill_forge_reviews.sql`, `supabase/migrations/20260517000300_soul_profiles.sql`, `supabase/migrations/20260518000100_mem0_mvp_provider.sql`, `supabase/migrations/20260518000200_runtime_store_invocation_handoffs.sql`, `supabase/migrations/20260519000100_seat_profiles_agent_registrations.sql`, `supabase/migrations/20260525000600_extensions_catalog.sql`, `supabase/migrations/20260525000700_tool_inspection_run_events.sql`, `supabase/migrations/20260525001000_acp_bridge.sql`, and later migrations.

The migration should be checked for:

- enum creation
- RLS helper functions
- global/project scope constraints
- harness profile and hook event tables
- encryption key and encrypted payload tables
- resource version, checkpoint, and checkpoint item tables
- skill forge review, support file, usage, and curation tables
- Soul profile and evolution-event tables
- mem0 provider connection and memory offload candidate tables
- approval consumption and tool invocation attempt tables
- handoff tables
- extension catalog, install, binding, activation, and tool metadata tables
- `ToolInspectionCompleted` run-event enum value for persisted inspection timelines
- ACP session and capability-snapshot tables, resource-version enum values, descriptor hashes, and actor/surface/project indexes
- vector column creation
- read/write/admin policies

## Fast vs full gate

`pnpm verify:fast` (also used by the shared git pre-push hook) invokes
`scripts/verify-fast.mjs`. Every plan begins with `scripts/quality-fast.mjs`,
retaining whitespace, syntax, governed-mutation, egress, surface-parity,
registration and core guardrail checks. Locally the runner compares HEAD with the
merge base of `origin/main` and includes staged, unstaged and untracked changes.
Without a local merge base it compares against Git's empty tree. Initial pushes
and root workflow dispatches also use the empty tree; missing requested commits
or a missing PR merge base require FULL, never an empty successful selection.

Before host probes or suites, the source-only `scripts/check-gate-pins.mjs` guard checks
reviewed CLI subprocess ownership hashes and the active perf goal's protected artifacts.
Missing or stale bytes fail the normal candidate pre-push before it schedules FULL. Pins
are refreshed only after independent review; the guard never updates them automatically
and does not compare superseded historical goals. Direct checks of the current 6 CLI
owners and 36 perf artifacts took 0.77–1.38 seconds locally. This does not cancel sibling
jobs in a FULL workflow that was scheduled separately.

The same early phase runs `node scripts/gen-cli-reference.mjs --check`. This source-only
check refuses unsupported flag expressions or a stale generated reference before the
long CLI shards run; it does not import the CLI runtime or rewrite the document.

After the host preflight, the fast gate also runs the syntax-runner and source-byte
fixture contracts. These retain one batched syntax child, execute the real byte scanner,
and prove that corrupt input stops before the two early guards or package work. Changes
to the quality runner's command list must keep these contracts passing before FULL.

Before handing off a change to TypeScript tests, run the changed package's typecheck
as well as its focused Vitest files, for example `pnpm --filter @serai/cli typecheck`.
Vitest transpilation can execute tests that TypeScript rejects, including unchecked
regex captures or duplicate imports. This package check catches those errors before
an expensive runner turn; the final candidate still needs the complete root gates.

The supported hook is `scripts/git-hooks/pre-push`, installed with
`git config core.hooksPath scripts/git-hooks` in a checkout with no existing custom hooks.
When sharing another hook directory, preserve its other checks and replace its plain
`pnpm verify:fast` invocation with `pnpm verify:fast --pre-push "$@"`, forwarding Git's
original stdin unchanged. The hook reads Git's destination refs and pushed SHAs; no
caller-supplied CI-pass environment flag grants a deferral.

For `--pre-push`, the egress inventory reads each distinct non-deleted pushed tip's
immutable Git commit and that commit's own quality baseline (`ls-tree -z` plus
batch `cat-file`), before any FULL stamp reuse. Annotated commit tags are peeled
without Git replacements. Checkout, staged and untracked egress edits cannot
change this measurement; no stash, checkout, index or user WIP is modified.
Malformed/missing objects, missing scoped roots/baseline, relevant non-UTF8 paths,
scoped symlinks (including root ancestors) and submodules fail closed. Excluded
`node_modules`, `dist` and `.next` entries remain excluded, including symlinks.
The regression-only baseline environment override does not affect commit checks.
Each snapshot has one shared 30-second Git deadline, further bounded by the FAST
budget remaining across all pushed tips. Timeout fails the gate; it cannot skip a tip.
The quality runner accepts only its documented committed-ID argument grammar;
scanner bypass flags such as `--no-check` cannot be forwarded through the gate.

This is a bounded CD-31 egress fix: other guardrails and package gates still read
the checkout, and canonical FULL on the exact candidate remains required. A
non-HEAD or distinct-tip push takes the existing FULL path unless an existing
CI deferral qualifies; it cannot reuse or write the checkout FULL stamp. Empty
or deletion-only input ships no objects, so it keeps the checkout plan's tier
(no FULL escalation), scans no egress commits and earns no stamp.
Multiple refs deduplicating to HEAD retain the existing clean-tree stamp rules;
HEAD movement before/during execution prevents stamping an unrelated commit.
`--local` feedback cannot be combined with `--pre-push`.
Gate logs, summary and evidence metadata distinguish pushed-egress coverage from
checkout coverage. Local FULL evidence recognizes exactly one alternate quality
command form, `--committed --commit <captured-HEAD>`, on a clean, consistently
captured HEAD/tree with one deduplicated pushed tip. All other commands and test
inventory requirements stay pinned. Non-HEAD/multi-tip/deletion-only modes cannot
claim complete checkout or pushed-candidate FULL evidence. The evidence reader,
egress scanner and snapshot helper are included in the FULL stamp fingerprint.

Focused, network-free regressions: `node --test scripts/pushed-commit-egress.test.mjs
scripts/verify-fast-push.test.mjs`. The first suite uses disposable SHA1 and
SHA256 repositories, including tabs/newlines in Git paths, and injected plan
runners; it never executes the actual pre-push gate or package commands.
Register the new suite through the integrator-owned test registry at landing.

A clean HEAD push to `refs/heads/land/**` runs only the same cheap guardrails, with the
300-second FAST budget and test lock disabled. CI will run FULL on that exact SHA.
A push to `refs/heads/main` gets the same cheap plan only after the hook itself uses
`gh run list/view` for that SHA and verifies a completed, successful push-event FULL
run on `main` or `land/**` (or a successful FULL delta run, below) against the workflow **in that commit**. The shared
`scripts/full-evidence.mjs` validator requires every workflow job/matrix shard and
every required named step; only statically false matrix guards permit skipped steps.
Unsupported workflow expressions fail closed. Missing/red/incomplete CI, unavailable
`gh`, a different remote or SHA, a dirty checkout, and other destinations retain the
existing planner. Direct `verify:fast` and CI invocations retain their existing plans.
Multi-ref pushes defer only if every destination qualifies. CI deferral never writes
or reuses a local FULL pass stamp.

The queue's temporary worktree links installed root/workspace `node_modules` only
when its lockfile matches the original checkout, so source-mode cheap checks work
without another install or local build. A changed lockfile requires matching installed
dependencies before landing. Push commands allow six minutes for the five-minute
cheap hook budget. Hooks remain enabled on candidate, main and deletion pushes.

The host resource preflight runs from source before the build and reports swap and
process counts. On Linux, swap usage at or above 90% blocks the gate only when
`MemAvailable` is below both 10% of physical RAM and 1 GiB; unavailable or invalid
memory metrics retain the conservative swap-only check. macOS uses swap usage
relative to physical RAM because its swap capacity expands dynamically.
`SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP=1` explicitly overrides this gate check
for a controlled run (for example, `SERAI_HOST_PREFLIGHT_ALLOW_CRITICAL_SWAP=1 pnpm verify:fast`).
Only the exact value `1` enables the override; it does not bypass the fleet launch
resource governor.
Fleet launch envelope tests supply simulated resources through `--input` so their
assertions remain independent of live host swap and RAM.

CI supplies `SERAI_FAST_BASE` and `SERAI_FAST_HEAD` to the same public command.
An explicit local range uses
`SERAI_FAST_BASE=<base-sha> SERAI_FAST_HEAD=<head-sha> pnpm verify:fast`.
Local changes still participate in that range.

For each affected package and its consumers the runner builds the dependency
closure once and runs `pnpm --filter <package> exec tsc --noEmit`. Web, MCP and
bench run their full `test/` directory with `--maxWorkers=4` through the package
runner (`pnpm --filter <package> test -- test/ …`), so the no-output watchdog
described under the FULL tier applies. Every FAST and data-only child runs with
`SERAI_TEST_LOCK=0`: a 300-second gate never waits for the host package-test lock.

CLI FAST selects the union of the runtime import closure, TypeScript declaration
references, and reached subprocess verbs. The runtime closure starts at every
changed CLI source file and follows its consumers transitively, including
side-effect imports, imports of otherwise unrelated exports, named/star
re-exports, and dynamic imports whose strings the static resolver can evaluate
(literals, const identifiers, parentheses/casts, string concatenation, and
templates with fully resolved substitutions).
Type-only imports and re-exports do not add runtime edges. Changed test files are
selected directly. The declaration graph compares function declarations in the
base/head snapshots and HEAD against local source edits; it adds coverage without
pruning the runtime closure. If a changed function from an explicit historical
range has since been retired on the current checkout, the declaration graph
follows its same-file references to surviving current callers. A retired export
or a module-level consumer conservatively includes the whole current module.

Computed and unresolved imports never cause FULL by themselves. They have three
classes:

- A provably external target adds no CLI edge: bare packages (after resolving
  aliases), package resolution calls, or finite paths/URLs outside `apps/cli`.
  The resolver follows local constants, both branches of conditional URLs, and
  imported Node path/URL helpers. For example, the bench source loader resolves
  to `packages/bench/src/index.ts`; the core source/dist URLs remain external.
- A computed target with a static directory prefix inside `apps/cli/src`, such as
  `./handlers/${name}.js`, makes its importing module a consumer of every `.ts`
  file below that prefix, including nested directories.
- An unclassifiable target makes its importing module a potential consumer of
  every changed CLI source file. The selector includes that module's reverse
  import closure and prints a reason naming the module and expression. This
  applies even when no known import connects it to the changed file.

Tracked `.js`, `.mjs`, and `.cjs` files under CLI are graph nodes, including
CommonJS require edges. Local TypeScript path aliases resolve to ordinary edges.
Other assets do not import CLI source; changing any non-`src/**/*.ts` module
still escalates through the file-pattern rule. Unknown calls, mixed known/unknown
URL branches, and cwd-dependent paths retain the potential-consumer fallback.

Module initialization changes, changed imports, new/deleted source,
CLI entrypoint/configuration/helper changes, and an empty affected selection
require FULL. Type-only edits still receive the retained typecheck.

Subprocess coverage comes from the actual CLI dispatch cases and command guards,
including fall-through aliases. A directly dispatched handler's `command` branches
are followed for that verb. Literal argv and unmodified local const argv identify
subprocess consumers; computed argv retains conservative coverage. Opaque fixture
transports have explicit ownership in `CLI_RUNTIME_OWNERS` in
`scripts/verify-fast.mjs`. Their content hashes must match the reviewed suites; any
drift requires FULL and an ownership review. Import-graph coverage always remains
in addition to these transport owners.

Every CLI selection also runs `contract-drift.test.ts`, `hook-parity.test.ts`, and
`cli-subprocess-onboard-sharing.test.ts` as canaries. Up to eight independent Vitest
processes partition the selected files into explicit file lists, using prior
complete-suite durations as scheduling hints; unknown files receive a default
weight and are still selected. Each uses `--maxWorkers=1 --passWithNoTests=false`,
a separate disposable HOME under the user cache directory, and its own child log.
The fixture HOME uses a persistent-classified path so shim persistence tests keep
their intended semantics. Each worker retains serialized file execution. If selected,
`cli-bundle.test.ts` remains a separate first build/provenance leg. It and
`bench-host-command-script.test.ts` rebuild and mutate owned workspace copies;
neither prepares the checkout's dist for the other files. Dependency closure
builds remain a prerequisite.
Other fixtures use unique temporary directories, allocated loopback ports, and
unique repository-relative report names. CLI typecheck overlaps the test shards
after dependency builds and the isolated bundle test finish; checkout builds
finish before the shard phase.

FAST has a 300-second wall-clock budget across selection, guards, builds,
typechecks and tests. A deadline terminates active child process groups and fails
the gate. An empty shard, child error, signal, or nonzero exit also fails; all
shards must succeed before later steps run. Each child prints its retained log
path for diagnosis. Documentation-only changes retain the static checks.

**Data-only lane.** Two exact tracked paths are data, not code: `reports/backlog.md`
and the root `.gitignore` (`DATA_ONLY_FILES` in `scripts/verify-fast.mjs`). A diff
made only of them, optionally with documentation, is FAST with no build and no
workspace suite: the guardrails, then `scripts/check-data-only-change.mjs --base
<base> --head <head> -- <paths>`, then (for `.gitignore` only) the three existing
test files that read the committed `.gitignore` (`scripts/fleet-assets.test.mjs`,
web `gitignore-lane-home`, CLI `fleet-program-host`). The checker requires each
data file to be a regular UTF-8 file without NUL bytes, both at HEAD (mode
`100644`) and in the working tree. It fails:

- a line that ANY commit in `base..HEAD` added (side-branch commits included via
  `--full-history`, merges diffed against their first parent), or an uncommitted
  added line, that carries a credential shape; a secret
  added and removed again in the range still fails, and commit-to-commit diffs
  ignore local clean filters. Findings name the commit or working tree, the line and
  the class, never the text. A match is an obvious fixture only when its secret part
  starts with `FAKE`, `TEST`, `EXAMPLE`, `DUMMY`, `PLACEHOLDER` or `REDACTED` in
  exactly that upper case, or is all placeholder characters (`x`, `X`, `*`, `.`,
  `_`, `-`); a URL password counts as a template only when the whole password is
  `<...>`, `[...]`, `${VAR}` or `$VAR`;
- a conflict marker added to the final content (HEAD or the working tree): a line
  starting `<<<<<<< ` or `>>>>>>> `, or a whole-line `=======` / `||||||| ...`
  between such an opener and closer. A lone `=======` (a markdown setext underline)
  passes, and a conflict resolved by a later commit in the range is not reported.

The root `.gitignore` stays in the lane only while its change is **purely
additive**. Relative to the base, and from HEAD to the working tree, the diff may add
non-negated rule lines, comments and blank lines, and remove comments and blank
lines; anything else takes FULL. So removing or editing an existing rule (an edit
is a removal plus an addition, and so is moving a rule), or adding any line that
starts with `!`, sends the push to FULL; the FULL reason names each offence by line
number, never by its text. An additive edit can only ignore more paths, never
fewer. The planner applies this rule before planning the lane, and the checker
applies it again. On top of it, the checker keeps a second layer of sentinel
probes. Paths in `MUST_STAY_IGNORED`, a fixed list derived on 2026-09-24 from the
rules of that day (env files at every depth, build output, local reports, PII and
personal files, each fleet campaign's exhaust, bench scratch and more), must stay
ignored. Paths in `MUST_NOT_BE_IGNORED` (`reports/backlog.md`, `.env.example`,
`apps/web/.env.example`, an `icons/` asset, `fleets/README.md`,
`fleets/templates/*.mjs`, `fleets/self-improve/program.mjs`, `.bench/baselines/`,
`.serai/config.json`) must not become ignored. The sentinel list is not complete;
the additive rule is what makes a new or changed rule safe. Every path is judged in
a throwaway repository seeded with the root and nested `.gitignore` files (so
`.git/info/exclude` and `core.excludesFile` cannot mask anything), under both
`core.ignoreCase` values. A tracked file that newly matches a rule is printed as a
note, not a failure.

Whitespace is not checked by the checker, matching the FULL pre-push gate; the
guardrails' `git diff --check` prints only `<path>:<line>: <problem>` locations,
never the offending line. The lane is exact and fail-closed: any other path in the
selection (source, test, config, lockfile, migration, script, workflow,
`package.json`, a nested `.gitignore`, a rename away from a data path) keeps the
old rule and escalates to FULL, as do a data file that is deleted or not a regular
file on disk or at HEAD, and a missing comparison base. The selection is still
`origin/main`'s merge base to HEAD plus local and untracked files, so the closeout
`chore(backlog): sync` commit (CLAUDE.md) takes seconds only when nothing but data
and docs changed. `scripts/verify-fast.test.mjs` discovers every test that reads the
committed `.gitignore` and fails until the lane lists it.

Core changes, changes to another workspace consumed by CLI, shared configuration changes (`pnpm-lock.yaml`, root `package.json`,
any `tsconfig*.json`, `scripts/`, `.github/`, or the workspace manifest), unknown
source paths, and unavailable comparison history escalate to FULL: guardrails,
`pnpm typecheck`, `pnpm build`, then the remaining steps of the root `test` script
(`scripts/check-package-manager.mjs`, the standalone gate, the serialized workspace suites)
run directly: the guardrails are `scripts/quality-fast.mjs`, and root `pnpm test` would run it a
second time. `scripts/verify-fast.test.mjs` compares that list with `package.json`, so a step
added to the root `test` script fails there until FULL runs it too. FULL runs the complete deterministic
suite without the FAST deadline. The public CLI-only and web-only commands must
finish in less than 300 seconds on the validation host; validate with the explicit
range command above and retain wall time, exit status and child logs.

### Local feedback and a dedicated FULL runner

Use `SERAI_FAST_BASE=<base-sha> SERAI_FAST_HEAD=HEAD VITEST_MAX_FORKS=2 pnpm verify:fast --local`
on the laptop. This explicit mode runs the static guardrails, builds the selected non-web package
closures, typechecks the changed packages and discovered test consumers, and runs only the affected
test files. It follows static imports, re-exports, type imports and literal dynamic imports across
workspace packages, including web source aliases and workspace export branches, plus literal
filesystem reads and built-artifact source twins. Setup changes select the package's tests;
package manifest and compiler configuration changes also select dependent workspaces, and shared
root configuration selects the whole local inventory. A changed source with no proven test consumer
widens to its package and dependents. Standalone script consumers use the pinned `tsx` loader. The
same 300-second FAST deadline and host-lock bypass apply. Missing comparison history fails before
selection. [`LOCAL_TEST_SELECTION.md`](LOCAL_TEST_SELECTION.md) documents the dependency witnesses,
named escalation reasons and the `serai.local-test-selection.v1` result.

`--local` is **feedback only** and always prints that FULL is still required. Computed module loads,
computed filesystem reads, subprocess dispatch and undeclared cross-package runtime loading are not
proven by this graph; they are reported as escalations or deferred FULL gaps. A local pass never
reads or writes a FULL stamp and never replaces the landing check. Plain `verify:fast`,
`--defer-full`, and the existing pre-push/deploy contracts retain their behavior. A large affected
selection can hit the FAST deadline; its partial results do not authorize landing. The complete
result belongs on the runner.

An integrator can prepare a reviewed, immutable `land/<candidate>` branch and run
`.github/workflows/full.yml` there. The workflow no longer runs on pushes to `main`: the `main`
ruleset requires a successful `FULL ready` check on the pushed SHA itself, so a fast-forward of a
FULL-green candidate reruns nothing and a SHA without one cannot reach `main`. It supports manual
dispatch. Configure the repository variable `SERAI_FULL_RUNNER_LABELS` to a JSON array of the
operator's isolated self-hosted runner labels (including `self-hosted`). Manual dispatch can supply
`runner_labels` for a particular pool. The default preserves the existing `["self-hosted", "serai-ci"]` pool; set the variable
to select a different dedicated pool. Runner setup and branch protection remain operator actions.

FULL keeps independent quality, standalone and package legs: all five packages remain covered,
core has two shards and CLI has four, each job builds its own prerequisites, and package logs/JSON
reports survive failures. FULL and FULL delta each run one dependency build per package job:
CLI/MCP jobs build the union of those two dependency closures; core, bench and web jobs build
their own closure. The test suites do not provision the checkout's dist: the bundle and host
benchmark suites rebuild and tamper only with their owned workspace copies. Build-before-test
ordering, argv and failure propagation are covered by `packages/core/test/ci-workflow.test.ts`.
Every Vitest job is capped at two workers. Quality includes the same
static guardrails as root `pnpm test`, typecheck/build, registration, and performance budgets.
Core's test compiler (`typecheck` and its identical `lint` command) receives a 6144 MiB old-space
heap explicitly on its Node invocation. The runner container has 12 GB; other compilers, builds,
Vitest controllers and workers keep their own defaults rather than inheriting `NODE_OPTIONS`.

Every package loads `scripts/vitest-worker-yield.mjs`, which yields a real event-loop turn after
each test. Vitest 3.2.7 sends progress RPCs asynchronously; a chain of synchronous tests otherwise
drains only microtasks and can leave replies unread beyond the 60s RPC deadline, even with two
forks and every test passing. This setup also yields under fake test timers. Individual long child
processes must be awaited asynchronously (as in the bench readiness and MCP nested-suite probes),
since a between-test yield cannot interrupt one blocking case. Test/hook/RPC deadlines and
unhandled-error failure behavior remain unchanged; the fix needs no dependency upgrade.

The final **`FULL ready`** job runs with `always()` and succeeds only if every leg succeeded;
failure, cancellation, skipping and missing results all fail it. It has read-only permissions and
emits a GitHub Actions check on the workflow's exact `github.sha` without posting a separate status.

The landing step must require a completed successful `FULL ready` check from this repository's
`full.yml` workflow for the **exact candidate SHA**, with all shard jobs successful. Check runs can
be read through the commits/check-runs API and tied to the corresponding Actions run and workflow;
check the run's head SHA, branch and workflow identity as well as the check name. A successful run
for an older SHA, a PR merge SHA, another workflow, or an ancestor is insufficient. If rebasing or
amending changes the candidate SHA, run FULL again. Fast-forward landing preserves the tested SHA.
No branch protection, runner registration or remote publication is performed by these scripts.

**FULL delta** (`.github/workflows/full-delta.yml`, `scripts/full-delta-plan.mjs`) shortens the
repair loop after a red FULL when the repair only edits test files. It is dispatched by hand on a
`land-delta/<candidate>` branch (no push trigger) with the base candidate's SHA. The plan job
refuses unless the base is an ancestor with a completed push-event FULL run on a `land/**` branch,
every package leg of that run ended success or failure, every failing leg left a test report that
names its failed files, and the difference from the base consists only of modified (not added,
deleted or renamed) `test/**/*.test.ts|mts|tsx` files of the five packages; source, helpers,
fixtures, registry, workflow and lockfile changes need a complete FULL. The base must be the nearest
candidate with a FULL run (no FULL run on the candidate or between), at most seven days old, matched
leg by leg to its own attempt's reports (a base whose run used "re-run failed jobs" therefore
refuses and needs a fresh complete FULL). The planner derives the complete package/shard and
required-build inventory from the base commit's workflow, rejects missing, duplicate or unexpected
package jobs, and requires every job to belong to the selected run attempt. Each matched artifact must
retain its actual `runner-leg` gate envelope with the exact base SHA/tree, Actions run id, attempt
and workflow ref. Before/after candidates must be clean and unchanged; missing or duplicate
producer envelopes, mismatched recorded exits and incomplete test steps refuse reuse. A failing
leg must have exited 1 with no unhandled error
(Vitest reports the file that leaked an unhandled rejection as passed), or the plan refuses. It then
reruns, per package and in parts sized by FULL's per-file cost, the changed files, the base run's
failed files, every ratchet, inventory, contract, catalog, registry, bundle and import-graph test
and every test that reads other test files (it names a test file or pattern, reads the registry or
lists a test directory), while the quality and standalone legs run in full. The rerun runs these
files under lighter load than their FULL shard, so a timing bound repaired this way can still be
tight in the next complete FULL. Its
final job is also named `FULL ready`, so the same `main` ruleset check accepts it. The proof is
FULL on the base plus this rerun on the exact candidate: every test file outside the rerun has the
same content and the same imports as in the base run.

`verify:full`, `verify:fast` and `verify:release` also write a versioned machine-readable
gate result. It separates selected registry files, actual Node/Vitest observations, missing
prerequisites, unexecuted commands and local stamp reuse. FULL's existing standalone and package
jobs retain matching run/attempt/candidate envelopes. The join reader requires every shard and
the standalone inventory; a successful `needs` snapshot cannot fill an absent artifact. These
reports do not authenticate or replace the GitHub `FULL ready` check. See
[`VERIFICATION_EVIDENCE.md`](VERIFICATION_EVIDENCE.md) for the schema, reader commands and limits.

### Deterministic timing and setup cost

Debounce, timeout order, slot-wait budgets and synchronous enrichment budgets use fake time or
explicit start/completion acknowledgements. The native watcher smoke acknowledges delivery before
advancing its fake debounce clock; it has no fixed arming or quiet-period sleeps. Native process,
filesystem and database integration probes retain real I/O and bounded hang guards. Native timer
spacing and explicit performance benchmarks remain real measurements on their appropriate runner.

Core's per-file setup isolates HOME and hydrate slots without importing the scheduler runner graph.
Suites that execute schedules load those runners explicitly. Retention's semantic tests adapt the
platform scheduler to spend the same virtual intervals; a separate native-spacing test covers the
production timer. No source behavior, assertions, test files or coverage gates are removed.

Focused two-worker measurements on the same checkout: a 14-file sample retained 1,139 passing tests
and one existing TODO while wall time fell from 6.38 s to 4.89 s (23%); aggregate setup fell from
5.59 s to 86 ms. The 104-test retention file fell from 18.27 s to 433 ms of test time. The watcher
file's 60-test baseline took 2.84 s of test time; the updated 61-test file took 360 ms. These are
focused samples, not an end-to-end FULL measurement; runner throughput depends on its capacity.

SQLite's focused six-test sample took 83.9 s after the worker-startup change versus 88.4 s at the
baseline. This is evidence for that sample only. CLI parallelism, copied build fixtures and
deduplicated FULL dependency builds have no verified end-to-end speedup measurement here;
integration requires a complete runner FULL result for the combined candidate.

### Pushing a FULL-tier change

Nearly every real push is FULL: touching `packages/core/`, `scripts/`, a shared
config, or any unowned non-doc file outside the data-only lane escalates. Run the gate **once, yourself,
before `git push`**:

```bash
pnpm verify:fast   # then git push — the pre-push hook re-runs the same plan and reuses the stamp
```

- **Fork cap.** FULL children inherit `VITEST_MAX_FORKS =
  max(2, floor(availableParallelism() / 3))` and `VITEST_MIN_FORKS = 1`, printed
  on the plan line. Without it the default fan-out puts a 10-core machine at load
  average ~150, and the web suite's 5 s test timeouts and the CLI suite's 25 s
  spawn timeouts go red although every file passes alone. An explicit
  `VITEST_MAX_FORKS` always wins — a **higher** value on a bigger machine
  included; an explicit `VITEST_MIN_FORKS` is kept too, except that a minimum
  above the effective maximum is clamped down to it with a warning, because
  vitest cannot be asked for more minimum than maximum forks. A
  non-positive-integer value is ignored with a warning line and the computed cap
  applies. The FAST tier keeps its own per-command `--maxWorkers` choices.
  `packages/core` and `packages/bench` run their test files in parallel under
  that cap — neither config sets `fileParallelism: false`, and each package's
  `test/vitest-config-parallelism.test.ts` pins it; a file that cannot share the
  host must go into a named serial group whose entry states the coupling.
  `apps/cli` uses isolated forks, defaults to at most two concurrent files per controller, and gives
  each file a private HOME and temporary directory. Its build/tamper suites use physically
  copied workspaces. Local cost-balanced shard controllers explicitly keep one worker each.
  `scripts/quality-full.mjs` applies the same cap to its own children
  (`scripts/gate-fork-cap.mjs` is the single definition, shared through
  `scripts/quality-lib.mjs`), so `verify:full`, `verify:prepush` and the deploy
  gate are capped as well, and it prints the effective value once.
- **Package-test lock and watchdog.** Every workspace `test` script runs
  `scripts/run-package-tests.mjs`. A package-wide run (no path argument, or
  `test/`) takes an advisory lock at `<git common dir>/serai-package-tests.lock`
  (`flock` on Linux, `lockf` on macOS, none on Windows), so full suites from
  linked worktrees of one repository run one at a time instead of contending
  into collect-phase hangs; a queued run prints
  `package tests: waiting for gate lock shared by sibling worktrees` once. A run
  that names a file or subdirectory never locks, and `SERAI_TEST_LOCK=0` opts any
  run out. FAST and data-only `verify:fast` children and fleet conductor gates
  always set it (the conductor already serializes its lanes, and its gate
  timeout would read a lock wait as a 124); FULL and root `pnpm test` lock.
  A locked run keeps a `serai-test-lock-*` marker directory in `TMPDIR` that
  records its runner; a runner that is SIGKILLed cannot remove it, so the next
  locked run sweeps the ones this user owns whose recorded runner no longer
  exists (one with no record only once it is a day old), never a live
  sibling's.
  The lock only covers runs that go through this script. Overlapping
  **direct** `vitest` runs — `pnpm exec vitest run` started by hand, twice in
  one checkout or alongside a package-wide run — are unsupported: they take no
  lock and no fork cap, share the package's `node_modules/.vite` cache and the
  host's cores, and a red or a hang from such an overlap is not evidence about
  the code. Run a whole package through its `test` script, and keep direct
  `vitest` to one targeted file at a time.
  Package-wide runs also get the fork cap above, unless the caller passed
  `--maxWorkers`/`--minWorkers`. A package-wide `@serai/cli` run is
  **sharded** by `scripts/run-cli-test-shards.mjs`, inside the same lock and
  watchdog: the file set is vitest's own (`vitest list --filesOnly`),
  `test/cli-bundle.test.ts` runs alone first as a build/provenance leg in an owned
  workspace copy, then `partitionCliTests`
  (`scripts/cli-test-partition.mjs`, the cost hints FAST uses too) spreads the
  rest over N = the effective `VITEST_MAX_FORKS` parallel
  `vitest run <files> --maxWorkers=1 --passWithNoTests=false` children. Every
  shard is awaited and prints a `cli shards:` summary line; the run exits with
  the first non-zero leg status (bundle, then shard 1..N), a shard silent for
  `SERAI_TEST_SILENCE_MS` is killed (124), and Ctrl-C reaches every shard. A
  caller `--outputFile=<path>` becomes one file per leg, `<path>.shard-<i>`
  (0 = the bundle leg). Only `--reporter=`, `--outputFile=` and `--silent` are
  forwarded: any other flag, an explicit worker count (CI's
  `--shard=… --maxWorkers=2`), a targeted run, or
  **`SERAI_CLI_TEST_SHARDS=1`** keeps one vitest process. Its isolated forks can
  run files concurrently. The config defaults to two workers; the package runner's
  fork environment cap still applies when no explicit worker count is supplied.
  For serial files, run
  `VITEST_MAX_FORKS=1 VITEST_MIN_FORKS=1 pnpm --filter @serai/cli test -- --maxWorkers=1`.
  Each file owns its HOME and temporary directory, and both
  rebuilding tests use copied workspaces. The checkout's dependency closure must
  be built explicitly before tests. The cost hints only balance shards;
  regenerate them on demand with
  `node scripts/cli-test-costs.mjs <json report(s) of a complete CLI run>`.
  A suite that prints nothing for
  `SERAI_TEST_SILENCE_MS` (default 600000; a queued run's clock starts when it
  gets the lock) is
  killed with `package tests: no output for <n>ms; killing stalled suite` and
  exits **124**. Ctrl-C reaches Vitest first (exit 130; SIGTERM exits 143) and is
  escalated to SIGKILL after 5 s. Interactive runs keep a PTY for Vitest's
  summary; its continuous redraws count as output, so the watchdog guards
  non-TTY runs (gates, CI, agents), not a terminal session. A space-separated
  flag value (`--reporter verbose`, `-t name`) reads as a path argument and
  skips the lock; use the `--flag=value` form for a locked full run.
- **Local CLI launch mode.** Focused CLI subprocess tests default to TypeScript source through `tsx`; keep that mode while editing. For a whole local `pnpm test` run, you may set `SERAI_TEST_BUILT_CLI=1` on that command immediately after a successful fresh root `pnpm build`. The switch runs the compiled CLI entry; it does not check that `dist` matches source. After any source change, rebuild before another built-mode run or unset the switch to return to source. Missing `apps/cli/dist/index.js` fails explicitly, with no source fallback. Use command-scoped settings, not a global export, and modest worker caps (for example two, or one under host heat); serialize heavy runs across worktrees.

  ```bash
  # From the repository root; no source edits between these commands.
  pnpm build && SERAI_TEST_BUILT_CLI=1 VITEST_MAX_FORKS=2 VITEST_MIN_FORKS=1 pnpm test

  # Focused source-mode feedback, even if an inherited shell set the switch.
  env -u SERAI_TEST_BUILT_CLI pnpm --filter @serai/cli exec vitest run test/sync-triage.test.ts --maxWorkers=1
  ```

  Give each gate its own log, capture its exit code immediately, and record the actual launch mode, worker caps, candidate SHA and working-tree changes with the result. A SHA alone does not identify dirty sources or stale artifacts. These commands are local evidence; they do not replace `pnpm verify:full` or the required remote FULL workflow for the exact published candidate. No speed improvement is claimed without a paired measurement.
- **Pass stamp.** After a FULL tier passes on a **clean** tree, the runner records
  `<git common dir>/serai-verify-stamps/<tree>.json`. A later `verify:fast` whose
  plan is FULL and whose tree matches exits in seconds with
  `verify:fast: FULL already passed on tree <12 hex> at <iso> (stamp) — reusing`.
  The key is `git rev-parse HEAD^{tree}`; clean means no uncommitted tracked
  change **and** no untracked non-ignored file (an untracked test or source file
  changes what the suites see). A dirty tree neither writes nor reuses a stamp and
  says which in one line. Cleanliness never trusts the user's git configuration:
  the status call pins `status.showUntrackedFiles=normal`,
  `core.untrackedCache=false`, `--porcelain=v1 --untracked-files=normal
  --ignore-submodules=none`, because `status.showUntrackedFiles=no` would
  otherwise hide an untracked test file and produce a stamp for a tree the suites
  never saw. `assume-unchanged` and `skip-worktree` bits cannot be forced off from
  the command line — they tell git not to look at the worktree at all — so a tree
  carrying either is **refused** outright, with a line naming the first offending
  path. Reuse also requires the same Node version, platform/arch, the same sha256
  of `scripts/verify-fast.mjs`, `scripts/quality-fast.mjs`, root `package.json`
  and `pnpm-lock.yaml`, the same `SERAI_SKIP_PERF` (a switch that removes a suite
  from the run), and a stamp younger than `SERAI_VERIFY_STAMP_MAX_AGE_MS`
  (default 12 h). Stamps live in the git **common** dir, so linked worktrees of
  one repository share them and they can never be committed; older ones are pruned
  on write. Immediately before writing, the tree, head and cleanliness are
  **re-sampled**: a tree that changed or became dirty while the gate ran records
  nothing and says so, since a ~46-minute run can be overtaken by the operator or
  a concurrent agent and stamping the pre-edit hash would be a false pass (the
  gate's own verdict is unaffected — a pass stays a pass). A malformed or
  unreadable stamp is never a pass, and a failed run records nothing.
  `SERAI_VERIFY_STAMP=off` disables both read and write.
  **The stamp is a convenience with exactly the trust level of the `--no-verify`
  flag everyone already has — it removes the reason to reach for that flag. It is
  not a security boundary; anyone who can write the stamp file can already skip
  the hook outright.**
- **Keepalive.** A FULL run inside `git push` can outlive the SSH connection: the
  hook prints "passed", `git push` exits 141, and nothing landed. Running the gate
  beforehand makes the hook a stamp lookup, but for the rare long hook use
  `GIT_SSH_COMMAND="ssh -o ServerAliveInterval=20" git push`. A FULL run with no
  reusable stamp says so before it starts: if `git push` then exits 141 after
  "passed", re-run `git push` to reuse the stamp just recorded.
- **`verify:prepush` composition.** `pnpm verify:prepush` (the deploy gate's default)
  is `pnpm verify:fast --defer-full && pnpm verify:full`. `verify:full` already runs
  typecheck, build and test, so with `--defer-full` a plan that would be FULL becomes
  tier `full-deferred`: `verify:fast: FULL deferred to verify:full (--defer-full);
  guardrails only` — the guardrail inventories run once and verify:full runs the
  suites once, instead of both. A deferred run neither reads nor writes the pass
  stamp. Data-only and FAST plans are unchanged by the flag, and the git pre-push
  hook passes Git ref updates to `verify:fast --pre-push <remote> <url>`.

Root `pnpm test` runs `scripts/quality-fast.mjs` (governed-mutation routes, egress
ratchet, surface parity, test registration) before the standalone and workspace
suites, so a green `test`/`typecheck`/`build` tri-gate implies the hook's first
step is green too. It previously did not, and a tri-gate-green tree was still
refused at push time on an egress-ratchet drift.

The complete local gate remains `pnpm verify:full`, including performance checks and optional
Python/browser prerequisites. For the runner landing path above, the main/landing-push
FULL workflow runs typecheck/build/budgets, standalone tests, and independent
package test jobs with failure artifacts. Core uses two isolated shards and CLI
uses four; each CLI shard builds its own artifacts. Reproduce a CLI shard with
`pnpm --filter @serai/cli exec vitest run --shard=1/4 --maxWorkers=2` after
`pnpm -r --filter '@serai/cli...' --workspace-concurrency=1 build`.

The existing `.github/workflows/ci.yml` still declares PR/push triggers and macOS
coverage. Its fast step now passes the explicit event base/head range, matching
`fast.yml`, so a package-only PR selects that package rather than FULL merely
because the range is absent. Shared changes still deliberately escalate to FULL.
Repository-level Actions enablement is an operator setting; adding workflow files
does not enable a disabled repository. PR fast checks and main-push full checks
still overlap across the workflows. Retiring a workflow remains an operator
choice because required check names, Actions enablement, and billing are affected.

**Self-hosted CI runners.** The Linux jobs use the repository's runner pool. FULL selects
it through `SERAI_FULL_RUNNER_LABELS` or the dispatch input described above; its default, and
the existing FAST/CI pool, use `[self-hosted, serai-ci]` (the `ci.yml` matrix names the pool by
its `serai-ci` label). Each job gets a fresh,
unprivileged container with no host mounts and no container-engine socket, the pool has a
fixed CPU and memory budget, and job containers can reach the internet but not the host or
its private networks. Pull-request workflows receive no secrets and use `pull_request`,
never `pull_request_target`. The pool is small, so on pull requests only the `fast` legs
run; `ci.yml`'s `full`, installer and static-runtime legs run on pushes to `main` and on
manual dispatch. The macOS and Windows legs run only on manual dispatch and, like the scheduled readiness probe, name
GitHub-hosted runners: the probe must observe the service from outside its host. The
runner image pins its runner version with auto-update off, so the image is rebuilt when
GitHub retires that version. Host, registration and removal steps are operator-private.

### Two CI tiers

| Tier | Workflow and runner | Runs on | Gate | Role |
| --- | --- | --- | --- | --- |
| POOL-CI | `baki-ci.yml`, an optional self-hosted runner pool | ready (non-draft) pull requests and `baki/**` pushes | `pnpm verify:fast --defer-full` | cheap signal |
| FULL | `full.yml`, the repository's `[self-hosted, serai-ci]` pool | every `land/**` candidate | the complete gate, ending in `FULL ready` | landing gate |
| FULL delta | `full-delta.yml`, the same pool | dispatched on a `land-delta/**` candidate whose only difference from a FULL-run base is modified package test files | the base's FULL run plus a rerun of those files, the base's failed files, every ratchet test and the complete quality and standalone legs, ending in `FULL ready` | landing gate for test-only repairs |

Code reaches `main` only with a green `FULL ready` check on its exact SHA (a FULL-green `land/**`
candidate, or FULL delta for a test-only repair), so POOL-CI is not the
completeness gate. It does not build `main`, skips drafts (marking a pull request ready for review
starts the run), does not start for a diff made only of `docs/**/*.md` and root `*.md`, and a new
push cancels the superseded run of the same pull request. Its pull-request gate is verify:fast's
own planner with `--defer-full`: data-only and FAST plans run exactly as they do anywhere else,
and a diff that verify:fast takes to its FULL tier (core, `scripts/`, `.github/`, shared
configuration, unowned paths, the CLI together with another workspace, or unavailable history) runs
only the guardrails. On that runner a FAST plan that builds the web closure needs more than the
300-second FAST deadline, so the workflow sets `SERAI_FAST_BUDGET_SECONDS=1200`; the plan is
unchanged. The override counts only inside GitHub Actions (`GITHUB_ACTIONS=true`), so a variable
left exported in a shell cannot relax the local or pre-push deadline, which stays 300 seconds.

When the workflow opts in with `SERAI_GATE_SUMMARY=1` the gate writes the job summary before the
run, after every step that passes, and with the result: the tier, each planned step marked passed,
failed, did not finish, or not run, and the changed paths. POOL-CI opts in only for its `defer-full`
and `verify:fast` gates, where verify:fast is the whole job, never for `verify:prepush`, whose step
goes on to run verify:full. A full-deferred plan says plainly that FULL coverage is deferred to the
FULL workflow on serai-ci and that no typecheck, build or package test ran in this gate; a
documentation-only summary notes that suites reading documentation run in FULL. The gate's own
children never see the summary file or the opt-in. Inside GitHub Actions every deferral is also a
`FULL deferred` notice in the checks list, and the log names where FULL went: the FULL workflow on
serai-ci under the opt-in, `verify:full` otherwise. A green POOL-CI run is feedback, never a
landing attestation.

A manual dispatch keeps every gate (`verify:fast` by default, `defer-full`, `verify:full`,
`verify:prepush`, `typecheck`, `build`), is never cancelled, and gets 90 minutes; pull-request runs
get 30. A dispatch names no comparison range, so the workflow compares it against its merge base
with `origin/main` (verify:fast's own fallback, `HEAD^`, would test only the branch's last commit).
When the dispatched commit has nothing beyond `origin/main`, the base is reported unavailable, which
verify:fast treats as FULL (or FULL deferred under `--defer-full`), never as an empty diff.

### Integrated readiness checks

The canonical suites include approval committed-effect/one-time-reservation races, native-memory cold/warm and HTTP authorization hydration, exact authored-body/work-receipt lineage, bounded skill-save input, context-recipe concurrency/fresh-process replay, and filesystem memory-delivery evidence. `sqlite-backup-restore.test.ts` verifies a live-WAL online backup and fresh-process continuation on disposable state; see `docs/SQLITE_BACKUP_RESTORE.md`.

`pnpm verify:first-run` drives the bounded fixture-HOME install/run rehearsal. Public-tree unit tests cover immutable commit/policy binding, unsafe paths, exact content review and owned output cleanup; `docs/PUBLIC_EXPORT.md` keeps repository release readiness separate from those local tests. `packages/bench/CONTEXT_READINESS_OFFLINE.md` documents the offline evaluator's measurement and unknown-result boundaries. None of these checks applies migrations or publishes the repository.

### Joined verifier proof regressions

`packages/core/test/verifier-proof.test.ts` covers exact independently required
criterion/check coverage, byte/profile/generation drift, unavailable or self-authored
admission, forged host observations, and always-pass/skip/error/undercovered checkers.
`apps/cli/test/verification-proof-runner.test.ts` uses disposable Git repositories
and actual Node subprocesses for the positive host-to-promotion path, weak checkers,
callback/entry substitution, mutated declarations, pre/post drift and process/output
failures. It uses no database or core mocks and touches no live HOME. Existing
promotion and fleet-join suites verify their additive unknown diagnostics and the
separate optional host requirement. Register the two new test files through the
integrator-owned test registry at landing; lanes do not edit that registry.

```bash
pnpm --filter @serai/core exec vitest run test/verifier-proof.test.ts test/fleet-join-verification.test.ts
pnpm --filter @serai/cli exec vitest run test/verification-proof-runner.test.ts test/verification-input-collector.test.ts
pnpm --filter @serai/bench exec vitest run test/promotion-record.test.ts
```

These focused regressions complement the full `pnpm build`, `pnpm typecheck` and
`pnpm test` gate. A passing disposable checker demonstrates only its admitted test
case set; it does not independently approve the implementation or authorize landing.
