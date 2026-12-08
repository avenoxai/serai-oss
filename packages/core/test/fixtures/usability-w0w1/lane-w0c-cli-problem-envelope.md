# Lane W0-C — cli-problem-envelope

## Mission
One typed problem contract for the CLI so failures are actionable and never lie: non-zero exits under --json, nearest-command suggestions, an ephemeral-backend mutation guard, and the transient-vs-stale-binding message split.

## Evidence (read these first, in the MAIN checkout)
- `reports/recon-usability-v1/lane-2-cli-error-ux.md` — the taxonomy, the 10 worst verbatim messages with rewrites, ranked fixes (P0: validate before hydration; reject mutations on implicit in-memory backend; shared typed CliProblem + renderer).
- `reports/recon-usability-v1/lane-1-cli-first-touch.md` — unknown subcommands under --json exit 0 with null; 306 verbs / 439 flags; aggregate required-flag validation exists (`apps/cli/src/cli-required-flags.ts:12-26`) but hydration/auth precedes it.
- `reports/recon-usability-v1/lane-10-dogfood-signal-mining.md` — theme #7: transient binding hydrate failure still prefixed "re-run hub connect" (`apps/cli/src/index.ts:3050`); the fleet runbook's silent fallback-store void-write class.

## Design (locked — implement as specified)

1. **`CliProblem` type + single renderer.** In apps/cli (new module `apps/cli/src/cli-problem.ts`):
   ```ts
   export interface CliProblem {
     code: string;               // stable snake_case, e.g. unknown_command, no_durable_backend, backend_unavailable, stale_binding
     message: string;            // one sentence, plain
     hint?: string;              // the next command to run, when one exists
     retryable: boolean;
     diagnosticRef?: string;     // receipt id / raw cause reference — raw causes go here, not in message
   }
   ```
   One render function for human mode (message + `fix:` hint line) and one for --json (`{"error": CliProblem}`), ALWAYS with non-zero exit. Route the existing dispatch error paths through it. Do not rewrite every handler — wrap at the dispatch boundary and convert the highest-traffic error classes (below); leave a follow-up map for stragglers in your completion.

2. **Unknown command/subcommand.** Validate the verb against the registry BEFORE runtime/store construction. Unknown → `unknown_command`, non-zero exit (json AND human), nearest-command suggestion by edit distance (registry names are in `hub commands` data). Same for known verb + unknown subcommand. This kills the exit-0-null class.

3. **Ephemeral-backend mutation guard.** When the resolved backend is in-memory fallback (no Supabase runtime env, no SERAI_STORE_PATH) and `SERAI_RUNTIME_MODE !== "demo"`: mutation actions refuse with `no_durable_backend` ("No durable store is configured. Configure the hub backend or SERAI_STORE_PATH. No write was attempted."). In demo mode, applying `connect` still refuses with `ephemeral_backend_connect` because installed credentials and repository bindings would outlive the process-local enrollment; other disposable demo mutations remain allowed. Classify actions via the existing risk/verb registry if present; otherwise add an explicit mutation-action classifier in ONE place with a test asserting well-known members (delegate, task complete, scratchpad write, log, applying connect). The classifier must be flag-aware: local early exits `connect --never` and `connect --dryRun` (`--dry-run`) are not durable-store mutations and must bypass the guard. Success JSON for mutation actions gains a `backend: "supabase"|"jsonl"|"memory"` field so silent misroutes become visible.

4. **Transient vs stale binding.** The binding-load failure path (index.ts ~3050 and the class around `Could not load repo binding ...; Re-run hub connect`): when the underlying cause is a timeout/store error, emit `backend_unavailable` (retryable: true, hint "Retry; run 'hub doctor' if it persists") and NEVER mention `hub connect`. Reserve `stale_binding` (+ hub connect hint) for authoritative mismatches (binding read succeeded, ids don't resolve). The current message already embeds the true cause string — branch on it structurally (typed cause), not by regexing prose.

5. **Truncated-uuid guidance.** Where an id-shaped argument is <36 chars and the lookup misses, append the hint "this looks truncated — pass the full UUID". (W0-B owns the delegation handlers; implement this in the shared problem layer as a helper and use it in the non-delegation id paths you touch; W0-B's handlers adopt it at integration.)

6. **Do NOT** touch hook/harness code, delegation handlers, or store internals. Your surface is dispatch, error construction, and the guard.

## OWNS
- `apps/cli/src/cli-problem.ts` (new) + tests
- Dispatch/error-boundary wiring in `apps/cli/src/index.ts` (error paths + verb validation ONLY — do not restructure dispatch)
- `apps/cli/src/cli-required-flags.ts` if pre-hydration validation needs it
- The mutation-verb classification point
- Tests: `apps/cli/test/cli-problem.test.ts` (new) + touched-path tests

## APPEND-ONLY shared (allowOverlap declared): apps/cli registries (flag/dispatch/help) — append entries only. `packages/core/src/index.ts` only if strictly needed (prefer keeping this lane cli-local).

## DO-NOT-TOUCH
- `apps/cli/src/handlers/delegation.ts` (lane W0-B), `apps/cli/src/harness-hook-core.ts` (lane W0-A), `packages/core/src/harness-enforcement.ts` (lane W1-B).

## Required tests
1. Unknown command under --json: non-zero exit + `unknown_command` + suggestion (regression: fails today with exit 0/null).
2. Unknown subcommand of a known verb: same contract.
3. Mutation action on implicit memory backend: refused, `no_durable_backend`, no write attempted (assert store untouched); other demo mutations still allowed, but applying `connect` refuses with `ephemeral_backend_connect` and writes no files; explicit SERAI_STORE_PATH allowed with `backend:"jsonl"` in success JSON. Applying `connect` is classified as a mutation, while `connect --never`, `connect --dryRun`, and `connect --dry-run` remain allowed local-only early exits and never construct a backend.
4. Binding failure with timeout cause → `backend_unavailable`, retryable, no "hub connect" text (exact regex); authoritative mismatch → `stale_binding` with hub connect hint.
5. Truncated-id helper: <36-char id-shaped arg → hint present.
6. Renderer: every CliProblem renders non-zero in both modes; --json shape pinned.

## Gate
Targeted vitest + `pnpm --filter @serai/cli exec tsc --noEmit -p .` (pipefail). Note: apps/cli tests may need `pnpm --filter @serai/core build` first if the barrel changed — run it in YOUR worktree if imports fail against stale dist.
