// CLI test scheduling: the cost hints and the greedy partition that spreads CLI test files over
// parallel `vitest run <files> --maxWorkers=1` children.
//
// Two gate legs share it: FAST (`scripts/verify-fast.mjs` planFastGate shards an affected CLI
// selection) and the package-wide FULL leg (`scripts/run-cli-test-shards.mjs`, reached through
// `scripts/run-package-tests.mjs`). It lives in its own module, with no TypeScript and no
// registration-graph imports, so the package runner can load it without paying for what
// `verify-fast.mjs` pulls in. `verify-fast.mjs` re-exports both names, so existing imports keep working.

// Scheduling hints from the complete CLI run of 2026-10-03 (`pnpm verify:fast, FULL integration gate t3b at origin/main 404d91cc9 on a frozen host; per-file times from its reporter log`), in seconds;
// regenerate with scripts/cli-test-costs.mjs. They only balance work: changing/removing a hint
// never changes test selection.
// Seven suites that arrived after that run (trigger-register-owner, crew-create-governed,
// crew-governed-verbs, store-backup, cli-subprocess-binding-store-diagnosis, print-human-render,
// skills-cli-id-string-refusal) carry hand estimates of about 0.67 s per `runHub` call site, the
// median of the measured subprocess suites; the next regeneration replaces them with measurements.
// scripts/cli-test-costs.test.mjs fails on a subprocess suite that has no entry here.
// 2026-10-10 focused extension: store-import-supabase measured 12.73 s (5 tests,
// VITEST_MAX_FORKS=2, --maxWorkers=2); scripts/cli-test-costs.mjs rounds it to 13 s.
// The remaining hints retain their original full-run measurements and estimates.
// 2026-10-11 train A focused extension: goals-cli-spawn measured 22.467 s
// (3 tests, VITEST_MAX_FORKS=2, --maxWorkers=2); the same generator rounds it to 22 s.
// PR #979 raises the suite to 7 runHub call sites, above the cost-coverage floor.
// 2026-10-11 train B focused extension: cli-subprocess-skill-read-surfaces measured 23.251 s
// (11 tests, VITEST_MAX_FORKS=2, --maxWorkers=2); the same generator rounds it to 23 s.
// PR #1023 adds the suite with 5 runHub call sites, at the cost-coverage floor.
export const CLI_TEST_COST_SECONDS = Object.freeze({
  "test/admin-version.test.ts": 6,
  "test/bench-hook-latency-json.test.ts": 20,
  "test/bench-host-command-script.test.ts": 3,
  "test/bench-l2-shipping-parity.test.ts": 3,
  "test/bench-l2-shipping-render.test.ts": 2,
  "test/bench-l2.test.ts": 20,
  "test/bench-latency.test.ts": 3,
  "test/bench-reportpath.test.ts": 2,
  "test/bench-run.test.ts": 23,
  "test/bridge-wait.test.ts": 41,
  "test/bundle-parity.test.ts": 2,
  "test/bypass-visibility.test.ts": 5,
  "test/cli-bundle.test.ts": 15,
  "test/cli-contract-drift.test.ts": 20,
  "test/cli-help.test.ts": 2,
  "test/cli-problem-subprocess.test.ts": 10,
  "test/cli-subprocess-binding-store-diagnosis.test.ts": 3,
  "test/cli-subprocess-connect-2.test.ts": 7,
  "test/cli-subprocess-connect-3.test.ts": 8,
  "test/cli-subprocess-connect-4.test.ts": 9,
  "test/cli-subprocess-connect-5.test.ts": 9,
  "test/cli-subprocess-connect-6.test.ts": 10,
  "test/cli-subprocess-connect-7.test.ts": 8,
  "test/cli-subprocess-connect-8.test.ts": 7,
  "test/cli-subprocess-connect-ephemeral.test.ts": 2,
  "test/cli-subprocess-connect.test.ts": 8,
  "test/cli-subprocess-context-read-recipe.test.ts": 18,
  "test/cli-subprocess-disconnect-purge-sqlite.test.ts": 20,
  "test/cli-subprocess-documents-crew-2.test.ts": 7,
  "test/cli-subprocess-documents-crew-3.test.ts": 6,
  "test/cli-subprocess-documents-crew-4.test.ts": 9,
  "test/cli-subprocess-documents-crew-5.test.ts": 7,
  "test/cli-subprocess-documents-crew.test.ts": 8,
  "test/cli-subprocess-hooks-2.test.ts": 9,
  "test/cli-subprocess-hooks-3.test.ts": 9,
  "test/cli-subprocess-hooks-4.test.ts": 5,
  "test/cli-subprocess-hooks.test.ts": 8,
  "test/cli-subprocess-identity-2.test.ts": 7,
  "test/cli-subprocess-identity-3.test.ts": 10,
  "test/cli-subprocess-identity-4.test.ts": 5,
  "test/cli-subprocess-identity-5.test.ts": 6,
  "test/cli-subprocess-identity.test.ts": 7,
  "test/cli-subprocess-import-admin-2.test.ts": 11,
  "test/cli-subprocess-import-admin-3.test.ts": 7,
  "test/cli-subprocess-import-admin-4.test.ts": 12,
  "test/cli-subprocess-import-admin.test.ts": 4,
  "test/cli-subprocess-onboard-sharing-2.test.ts": 5,
  "test/cli-subprocess-onboard-sharing-3.test.ts": 15,
  "test/cli-subprocess-onboard-sharing-4.test.ts": 5,
  "test/cli-subprocess-onboard-sharing-5.test.ts": 5,
  "test/cli-subprocess-onboard-sharing-6.test.ts": 4,
  "test/cli-subprocess-onboard-sharing.test.ts": 5,
  "test/cli-subprocess-session-context-2.test.ts": 4,
  "test/cli-subprocess-session-context-3.test.ts": 11,
  "test/cli-subprocess-session-context-4.test.ts": 7,
  "test/cli-subprocess-session-context-5.test.ts": 5,
  "test/cli-subprocess-session-context-6.test.ts": 8,
  "test/cli-subprocess-session-context.test.ts": 11,
  "test/cli-subprocess-skill-read-surfaces.test.ts": 23,
  "test/cli-subprocess-skills-2.test.ts": 7,
  "test/cli-subprocess-skills-3.test.ts": 3,
  "test/cli-subprocess-skills-4.test.ts": 7,
  "test/cli-subprocess-skills-5.test.ts": 9,
  "test/cli-subprocess-skills-6.test.ts": 7,
  "test/cli-subprocess-skills.test.ts": 7,
  "test/cli-subprocess-status-events-2.test.ts": 5,
  "test/cli-subprocess-status-events.test.ts": 3,
  "test/cli-subprocess-tools-governance-2.test.ts": 6,
  "test/cli-subprocess-tools-governance-3.test.ts": 8,
  "test/cli-subprocess-tools-governance-4.test.ts": 3,
  "test/cli-subprocess-tools-governance-5.test.ts": 6,
  "test/cli-subprocess-tools-governance-6.test.ts": 5,
  "test/cli-subprocess-tools-governance-7.test.ts": 8,
  "test/cli-subprocess-tools-governance-8.test.ts": 2,
  "test/cli-subprocess-tools-governance.test.ts": 4,
  "test/cli-subprocess-workflow-tasks-2.test.ts": 5,
  "test/cli-subprocess-workflow-tasks-3.test.ts": 8,
  "test/cli-subprocess-workflow-tasks-4.test.ts": 6,
  "test/cli-subprocess-workflow-tasks-5.test.ts": 7,
  "test/cli-subprocess-workflow-tasks.test.ts": 8,
  "test/codex-session-end.test.ts": 16,
  "test/context-include-parsing.test.ts": 5,
  "test/context-read-recipe-concurrency.test.ts": 2,
  "test/crew-create-governed.test.ts": 4,
  "test/crew-governed-verbs.test.ts": 5,
  "test/dbperf-transport-budget.test.ts": 10,
  "test/delegation-handler.test.ts": 2,
  "test/first-run-clean-home.test.ts": 8,
  "test/fleet-closeout-contract.test.ts": 2,
  "test/fleet-conductor-daemon.test.ts": 13,
  "test/fleet-host-selfsync.test.ts": 7,
  "test/fleet-program-host.test.ts": 4,
  "test/fleet-remote.test.ts": 20,
  "test/fleet-supervisor.test.ts": 45,
  "test/goals-cli-spawn.test.ts": 22,
  "test/harness-hook-tuning.test.ts": 3,
  "test/harness-install-provenance.test.ts": 4,
  "test/harness-installed-tuning.test.ts": 3,
  "test/harness-reconcile.test.ts": 3,
  "test/harness-update-cli.test.ts": 50,
  "test/hermes-host-capabilities.test.ts": 4,
  "test/hook-core.test.ts": 4,
  "test/hook-deadline-auto-invoke.test.ts": 4,
  "test/hook-deadline-subprocess.test.ts": 5,
  "test/hook-declared-no-skill-closeout.test.ts": 17,
  "test/hook-parity.test.ts": 12,
  "test/hook-store-selection.test.ts": 2,
  "test/host-command-runtime.test.ts": 6,
  "test/host-command-subprocess.test.ts": 8,
  "test/host-command.test.ts": 3,
  "test/hub-hook-help.test.ts": 3,
  "test/hub-shim-doctor-drift.test.ts": 5,
  "test/hub-shim.test.ts": 3,
  "test/hydration-hints-surface-parity.test.ts": 3,
  "test/janitor-bench-purge-scope.cli.test.ts": 3,
  "test/janitor-bench-purge.cli.test.ts": 3,
  "test/join.test.ts": 5,
  "test/lifecycle-cost-snapshot-handler.test.ts": 20,
  "test/mem0-import.test.ts": 3,
  "test/operations-verbs.test.ts": 43,
  "test/permission-request-dispatch.test.ts": 5,
  "test/print-human-render.test.ts": 3,
  "test/scratchpad-cli.test.ts": 15,
  "test/secret-cli.test.ts": 7,
  "test/session-start-diet.test.ts": 3,
  "test/session-start-harness-error.test.ts": 3,
  "test/session-start-harness-preview.test.ts": 7,
  "test/skill-hint-arm-wiring.test.ts": 4,
  "test/skill-load-authoritative-clock.test.ts": 10,
  "test/skill-watcher.test.ts": 3,
  "test/skills-cli-id-string-refusal.test.ts": 3,
  "test/store-backup.test.ts": 10,
  "test/store-import-supabase.test.ts": 13,
  "test/store-recovery.test.ts": 13,
  "test/sync-daemon-degraded-facets.test.ts": 3,
  "test/sync-daemon.test.ts": 7,
  "test/task-ask-retry-envelope.test.ts": 4,
  "test/task-compact-envelope.test.ts": 2,
  "test/task-complete-errors.test.ts": 5,
  "test/trigger-register-owner.test.ts": 17,
  "test/unbound-hook-degradation.test.ts": 4,
  "test/vault-export.test.ts": 2,
  "test/vault-sync.test.ts": 2,
  "test/verb-flag-normalization.test.ts": 3,
  "test/wire.test.ts": 8
});

export function partitionCliTests(tests, count = 8) {
  if (!tests.length) throw new Error("empty CLI affected selection");
  const unique = [...new Set(tests)];
  if (!Number.isInteger(count) || count < 1) throw new Error("invalid CLI worker count");
  const buckets = Array.from({ length: Math.min(count, unique.length) }, () => ({ tests: [], cost: 0 }));
  for (const file of unique.sort((a, b) => (CLI_TEST_COST_SECONDS[b] ?? 1) - (CLI_TEST_COST_SECONDS[a] ?? 1) || a.localeCompare(b))) {
    const bucket = buckets.reduce((best, candidate) => candidate.cost < best.cost ? candidate : best);
    bucket.tests.push(file);
    bucket.cost += CLI_TEST_COST_SECONDS[file] ?? 1;
  }
  return buckets.map(bucket => bucket.tests.sort());
}
